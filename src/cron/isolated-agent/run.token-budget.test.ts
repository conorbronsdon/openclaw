import { describe, expect, it, vi } from "vitest";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { FailoverError } from "../../agents/failover-error.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { createCronRunTokenBudget } from "./run-token-budget.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import {
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  mockRunCronFallbackPassthrough,
  resolveCronSessionMock,
  runEmbeddedAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";
import type { CronCompletedPromptRun } from "./run.types.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

function budgetJob(tokenBudget: number) {
  return makeIsolatedAgentParamsFixture({
    job: makeIsolatedAgentJobFixture({
      payload: { kind: "agentTurn", message: "loop", tokenBudget },
    }),
  });
}

function reportModelCall(params: RunEmbeddedAgentInternalParams, totalTokens: number) {
  params.onExecutionPhase?.({ phase: "model_call_started" });
  void params.onAgentEvent?.({ stream: "usage", data: { outputTokens: 10, totalTokens } });
}

describe("runCronIsolatedAgentTurn token budget", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("stops a run before its next step once it reaches the budget", async () => {
    resolveCronSessionMock.mockReturnValue(makeCronSession());
    mockRunCronFallbackPassthrough();
    const toolsStarted: string[] = [];
    runEmbeddedAgentMock.mockImplementationOnce(async (params: RunEmbeddedAgentInternalParams) => {
      reportModelCall(params, 600);
      params.onExecutionPhase?.({ phase: "tool_execution_started", tool: "exec" });
      toolsStarted.push(params.abortSignal?.aborted ? "aborted" : "first");
      reportModelCall(params, 1_200);
      params.onExecutionPhase?.({ phase: "tool_execution_started", tool: "exec" });
      toolsStarted.push(params.abortSignal?.aborted ? "aborted" : "second");
      const error = new Error("This operation was aborted");
      error.name = "AbortError";
      throw error;
    });

    const result = await runCronIsolatedAgentTurn(budgetJob(1_000));

    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining(
        "used at least 1,200 tokens and reached its token budget of 1,000",
      ),
      errorClassification: { kind: "permanent", recovery: "occurrence" },
      failureNotificationDetail: { kind: "token-budget", tokenBudget: 1_000 },
    });
    expect(toolsStarted).toEqual(["first", "aborted"]);
  });

  it("keeps a run that finishes on the response that crossed the budget", async () => {
    resolveCronSessionMock.mockReturnValue(makeCronSession());
    mockRunCronFallbackPassthrough();
    runEmbeddedAgentMock.mockImplementationOnce(async (params: RunEmbeddedAgentInternalParams) => {
      reportModelCall(params, 1_200);
      return {
        payloads: [{ text: "done" }],
        meta: { agentMeta: { usage: { input: 1_190, output: 10 } } },
      };
    });

    const result = await runCronIsolatedAgentTurn(budgetJob(1_000));

    expect(result).toMatchObject({ status: "ok", usage: { total_tokens: 1_200 } });
  });

  it.each([
    {
      order: "a finished prompt, then live usage",
      prompts: [
        [0, 700],
        [500, -1],
      ],
    },
    {
      order: "live usage, then a prompt with only terminal usage",
      prompts: [
        [700, -1],
        [0, 500],
      ],
    },
  ])("counts both prompts when it sees $order", ({ prompts }) => {
    const stops: number[] = [];
    const budget = createCronRunTokenBudget({
      tokenBudget: 1_000,
      stop: (error) => stops.push(error.tokenBudget),
    });
    const finished = (reported: number): CronCompletedPromptRun => ({
      runResult: {
        meta: {
          durationMs: 1,
          agentMeta: {
            sessionId: "s",
            provider: "p",
            model: "m",
            usage:
              reported < 0
                ? { usageReport: { state: "unavailable" } }
                : { input: reported, output: 0 },
          },
        },
      },
      fallbackProvider: "p",
      fallbackModel: "m",
      runStartedAt: 0,
      runEndedAt: 1,
    });
    const runs: CronCompletedPromptRun[] = [];
    let live = 0;
    for (const [index, [liveTokens, reported]] of prompts.entries()) {
      if (liveTokens) {
        live += liveTokens;
        budget?.noteAgentEvent({ stream: "usage", data: { outputTokens: 1, totalTokens: live } });
      }
      runs.push(finished(reported));
      budget?.notePromptsCompleted(runs);
      budget?.noteStepStarted();
      expect(stops).toEqual(index === 0 ? [] : [1_000]);
    }
  });

  it("does not start a fallback once the failed candidate reached the budget", async () => {
    resolveCronSessionMock.mockReturnValue(makeCronSession());
    const actual = await vi.importActual<typeof import("../../agents/model-fallback-runner.js")>(
      "../../agents/model-fallback-runner.js",
    );
    runWithModelFallbackMock.mockImplementation(actual.runWithModelFallback);
    runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentInternalParams) => {
      reportModelCall(params, 1_200);
      throw new FailoverError("LLM request timed out.", {
        reason: "timeout",
        provider: params.provider ?? "openai",
        model: params.model ?? "gpt-5.4",
      });
    });

    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        job: makeIsolatedAgentJobFixture({
          payload: {
            kind: "agentTurn",
            message: "loop",
            tokenBudget: 1_000,
            fallbacks: ["anthropic/claude-sonnet-4-6"],
          },
        }),
      }),
    );

    expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("reached its token budget of 1,000"),
    });
  });
});
