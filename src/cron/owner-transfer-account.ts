import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { resolveSessionAuthProfileOverrideSource } from "../config/sessions/auth-profile-override-provenance.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseUserModelAuthProfileId } from "../state/user-model-account-id.js";
import { listUserProfileAuthLinksAsync } from "../state/user-model-accounts.js";
import type { CronStoredJob } from "./types.js";

export async function readCronOwnerPersonalAccount(
  job: Pick<
    CronStoredJob,
    "runtimeAuthority" | "ownerProfileId" | "operatorSource" | "sourceConversation"
  >,
  cfg: OpenClawConfig,
  provider?: string,
): Promise<string | undefined> {
  const owner = job.ownerProfileId;
  const source = job.operatorSource?.source;
  const sessionKey =
    source?.kind === "gateway" ? job.sourceConversation?.sessionKey : source?.sessionKey;
  if (
    !job.runtimeAuthority ||
    !owner ||
    !source ||
    !sessionKey ||
    source.snapshot.profileId !== owner
  ) {
    return undefined;
  }
  const entry = await readSessionEntryInWorker({
    sessionKey,
    storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: source.agentId }),
    readConsistency: "latest",
  });
  const profileId = entry?.authProfileOverride?.trim();
  const pinned = resolveSessionAuthProfileOverrideSource(entry);
  if (!profileId || (pinned !== "user" && pinned !== "user-link")) {
    return undefined;
  }
  const links = await listUserProfileAuthLinksAsync(owner);
  return links.some(
    (link) => link.authProfileId === profileId && (!provider || link.provider === provider),
  )
    ? profileId
    : undefined;
}

export function transferredCronAuthContext(
  job:
    | Pick<CronStoredJob, "useTransferredOwnerAccount" | "ownerProfileId" | "operatorSource">
    | undefined,
  authority: AdmittedRunOperatorAuthority | undefined,
  entry: SessionEntry | undefined,
  key: string | undefined,
  configuredProfileId?: string,
) {
  if (!job?.useTransferredOwnerAccount) {
    return undefined;
  }
  const id = authority?.canonicalIdentity?.profileId;
  if (
    !id ||
    id !== job.ownerProfileId ||
    job.operatorSource?.source.snapshot.profileId !== id ||
    !entry ||
    !key
  ) {
    throw new Error("The receiving owner's authorized account is unavailable for this automation.");
  }
  const sessionEntry: SessionEntry = {
    sessionId: entry.sessionId,
    updatedAt: entry.updatedAt,
    model: entry.model,
  };
  const pinnedOwner =
    configuredProfileId && parseUserModelAuthProfileId(configuredProfileId)?.ownerProfileId;
  return {
    ...(pinnedOwner && pinnedOwner !== id ? { configuredProfileId: undefined } : {}),
    requesterProfileId: id,
    isNewSession: true,
    sessionKey: key,
    sessionStore: { [key]: sessionEntry },
    sessionEntry,
    storePath: undefined,
    reader: undefined,
  };
}
