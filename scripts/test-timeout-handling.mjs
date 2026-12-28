import { register } from "node:module";

process.env.GOOGLE_GENERATIVE_AI_API_KEY =
  process.env.GOOGLE_GENERATIVE_AI_API_KEY || "test-dummy-key";

const hooksSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "ai" && context.parentURL?.endsWith("/server/ai/agent.js")) {
    const real = await nextResolve(specifier, context);
    return {
      url: "mock:ai?real=" + encodeURIComponent(real.url),
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("mock:ai?real=")) {
    const realUrl = decodeURIComponent(url.slice("mock:ai?real=".length));
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export * from \${JSON.stringify(realUrl)};
        export function streamText(opts) {
          return globalThis.__MOCK_STREAM_TEXT__(opts);
        }
      \`,
    };
  }
  return nextLoad(url, context);
}
`;

register("data:text/javascript;base64," + Buffer.from(hooksSource).toString("base64"));

const { streamAiResponse } = await import("../server/ai/agent.js");

const dummyTools = {
  testTool: {
    description: "test tool",
    execute: async () => ({ success: true }),
  },
};

function createTimeoutError() {
  const err = new Error("The operation was aborted due to timeout");
  err.name = "TimeoutError";
  return err;
}

async function runCase1() {
  globalThis.__MOCK_STREAM_TEXT__ = () => ({
    fullStream: (async function* () {
      yield { type: "tool-call", toolName: "custom_non_direct_tool", args: { q: "test" } };
      yield {
        type: "tool-result",
        toolName: "custom_non_direct_tool",
        args: { q: "test" },
        result: { success: true },
      };
      throw createTimeoutError();
    })(),
    totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
  });

  let receivedErr = null;
  const res = streamAiResponse({
    prompt: "اختبار مهلة زمنية بعد نتيجة أداة",
    model: "gemini-3.1-flash-lite",
    tools: dummyTools,
    persistMessages: false,
    onError: (err) => {
      receivedErr = err;
    },
  });

  for await (const _ of res.fullStream) {
    // consume stream
  }

  if (receivedErr && receivedErr.message === "الرد اتأخر، جرّب تاني") {
    console.log("PASS [Case 1]: timeout after tool-result called onError with 'الرد اتأخر، جرّب تاني'");
    return true;
  }

  console.log(
    "FAIL [Case 1]: expected onError('الرد اتأخر، جرّب تاني'), got:",
    receivedErr?.message || receivedErr
  );
  return false;
}

async function runCase2() {
  globalThis.__MOCK_STREAM_TEXT__ = () => ({
    fullStream: (async function* () {
      yield { type: "tool-call", toolName: "openApplication", args: { app: "notepad" } };
      yield {
        type: "tool-result",
        toolName: "openApplication",
        args: { app: "notepad" },
        result: { success: true, app: "notepad" },
      };
      throw createTimeoutError();
    })(),
    totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
  });

  const logs = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args) => logs.push(args.join(" "));
  console.error = (...args) => logs.push(args.join(" "));

  try {
    const res = streamAiResponse({
      prompt: "اختبار مهلة زمنية لأداة مباشرة",
      model: "gemini-3.1-flash-lite",
      tools: dummyTools,
      persistMessages: false,
      onError: () => {},
    });

    for await (const _ of res.fullStream) {
      // consume stream
    }
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }

  const hasWarning = logs.some((l) => /timeout|abort|warn|error/i.test(l));
  if (hasWarning) {
    console.log("PASS [Case 2]: timeout in successful DIRECT_ACTION_TOOLS (openApplication) logged a warning");
    return true;
  }

  console.log(
    "FAIL [Case 2]: timeout in successful DIRECT_ACTION_TOOLS (openApplication) returned silently without logging a warning"
  );
  return false;
}

async function runCase3() {
  globalThis.__MOCK_STREAM_TEXT__ = () => ({
    fullStream: (async function* () {
      yield { type: "abort", reason: "The operation was aborted due to timeout" };
    })(),
    totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 0, totalTokens: 1 }),
    usage: Promise.resolve({ inputTokens: 1, outputTokens: 0, totalTokens: 1 }),
  });

  const logs = [];
  const origWarn = console.warn;
  console.warn = (...args) => logs.push(args.join(" "));

  let receivedErr = null;
  const textChunks = [];
  try {
    const res = streamAiResponse({
      prompt: "اختبار abort صامت داخل fullStream",
      model: "gemini-3.1-flash-lite",
      tools: dummyTools,
      persistMessages: false,
      onError: (err) => {
        receivedErr = err;
      },
    });

    for await (const part of res.fullStream) {
      if (part.type === "text-delta" && part.text) {
        textChunks.push(part.text);
      }
    }
  } finally {
    console.warn = origWarn;
  }

  const hasWarn = logs.some((l) => /abort|timeout/i.test(l));
  const hasText = textChunks.some((t) => t.includes("الرد اتأخر (Timeout)"));
  const hasErr = Boolean(receivedErr && /الرد اتأخر/.test(receivedErr.message));
  const ok = hasWarn && hasText && hasErr;

  if (ok) {
    console.log("PASS [Case 3]: part.type === 'abort' logged warning, yielded clear timeout message, and called onError");
    return true;
  }

  console.log(
    "FAIL [Case 3]:",
    JSON.stringify({ hasWarn, hasText, hasErr, textChunks, errMsg: receivedErr?.message })
  );
  return false;
}

const ok1 = await runCase1();
const ok2 = await runCase2();
const ok3 = await runCase3();
process.exit(ok1 && ok2 && ok3 ? 0 : 1);
