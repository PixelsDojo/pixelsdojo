import { handleWebsiteQuestionDetailed, WebsiteAnswer } from "./websiteAsk";
import { dispatchAskInProcessDetailed } from "./ask";
import { resolveChannel, resolveVerbosity, PixinChannel, ChatVerbosity } from "../services/pixinPersona";
import {
  sanitizeHistory, sanitizePlayerState, preserveCompanionContext, hasCompanionEconomyState,
} from "../services/chatHistory";

export interface PixinAnswerInput {
  question?: unknown;
  channel?: unknown;
  history?: unknown;
  playerState?: unknown;
  verbosity?: unknown;
  budgetMs?: number;
  codeOnly?: boolean;
}

export interface PixinAnswerResult extends WebsiteAnswer {
  channel: PixinChannel;
  verbosity: ChatVerbosity;
  debug?: Record<string, unknown>;
}

function companionMode(debug?: Record<string, unknown>): WebsiteAnswer["mode"] {
  if (!debug) return "code";
  if (debug.strategyFastPath || debug.taskboardTopPath || debug.coinStrategy || debug.taskboardListPath || debug.stackedFastPath) {
    return "code";
  }
  return "code";
}

export async function handlePixinAnswer(input: PixinAnswerInput): Promise<PixinAnswerResult> {
  const question = typeof input.question === "string" ? input.question.trim() : "";
  const channel = resolveChannel(input.channel);
  const history = sanitizeHistory(input.history);
  const verbosity = resolveVerbosity(input.verbosity);

  // In-game earnings path: marketplace prices + Stacked offers + inventory stay on
  // the existing deterministic /ask calculator. Never flatten that into website chat.
  if ((channel === "game" || hasCompanionEconomyState(input.playerState)) && input.playerState) {
    const context = preserveCompanionContext(input.playerState);
    const asked = await dispatchAskInProcessDetailed(question, context, history, verbosity);
    return {
      answer: asked.answer,
      mode: companionMode(asked.debug),
      ms: 0,
      channel: channel === "web" ? "game" : channel,
      verbosity: verbosity,
      debug: asked.debug,
    };
  }

  const playerState = sanitizePlayerState(input.playerState);
  const r = await handleWebsiteQuestionDetailed(question, {
    budgetMs: input.budgetMs,
    codeOnly: input.codeOnly,
    history: history,
    channel: channel,
    playerState: playerState,
    verbosity: verbosity,
  });
  return { ...r, channel: channel, verbosity: verbosity };
}
