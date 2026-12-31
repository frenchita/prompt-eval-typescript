import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';

const ROOT = import.meta.dirname;
const REPORT = 'report.json';
const ENDPOINT = 'https://api.openai.com/v1/responses';
const VERSIONS = ['A', 'B'] as const;
const LABELS = ['billing', 'access', 'other'];
const RATE_KEYS = ['INPUT_USD_PER_MTOK', 'CACHED_INPUT_USD_PER_MTOK', 'OUTPUT_USD_PER_MTOK'] as const;

type Version = (typeof VERSIONS)[number];
type Case = { id: string; input: string; expected: string };
type Usage = { input: number; cached: number; output: number };
type Result = {
  answer: string | null;
  status: string;
  usage: Usage;
  latencyMs: number | null;
  servedModel: string | null;
};
type ApiResponse = {
  status?: string;
  model?: string;
  output?: { type: string; content?: { type: string; text?: string }[] }[];
  usage?: {
    input_tokens: number;
    output_tokens: number;
    input_tokens_details?: { cached_tokens?: number };
  };
};

const DEMO_OUTPUTS: Record<Version, Record<string, string>> = {
  A: { c1: 'billing', c2: 'access', c3: 'other', c4: 'other', c5: 'other', c6: 'other' },
  B: { c1: 'billing', c2: 'access', c3: 'other', c4: 'billing', c5: 'access', c6: 'other' },
};
const DEMO_USAGE: Record<Version, Usage> = {
  A: { input: 50, cached: 0, output: 2 },
  B: { input: 100, cached: 20, output: 2 },
};
const DEMO_RATES = ['1', '0.25', '2'];

const readText = (name: string) => readFileSync(join(ROOT, name), 'utf8').replace(/^\uFEFF/, '');

function loadCases(): Case[] {
  const cases: unknown = JSON.parse(readText('cases.json'));
  if (!Array.isArray(cases) || !cases.length) throw new Error('cases.json must contain at least one case');
  const ids = new Set<string>();
  for (const item of cases) {
    if (!item?.id || typeof item.id !== 'string' || typeof item.input !== 'string' || !LABELS.includes(item.expected)) {
      throw new Error('Each case needs an id, input, and valid expected label');
    }
    if (ids.has(item.id)) throw new Error(`Duplicate case id: ${item.id}`);
    ids.add(item.id);
  }
  return cases;
}

function loadPrompts(): Record<Version, string> {
  const prompts = JSON.parse(readText('prompts.json'));
  if (VERSIONS.some((version) => typeof prompts?.[version] !== 'string' || !prompts[version].trim())) {
    throw new Error('prompts.json must provide non-empty prompts A and B');
  }
  return prompts;
}

function loadConfig(): NodeJS.Dict<string> {
  const file = existsSync(join(ROOT, '.env')) ? parseEnv(readText('.env')) : {};
  return { ...file, ...process.env };
}

// Money is kept as integers: 1 USD per million tokens is 1,000,000 picodollars per token.
function parseRate(value: string | undefined, key: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value?.trim() ?? '');
  if (!match) throw new Error(`Invalid ${key}`);
  return BigInt(match[1]! + (match[2] ?? '').padEnd(6, '0'));
}

function price(usage: Usage, [regular, cached, output]: bigint[]): bigint {
  return (
    BigInt(usage.input - usage.cached) * regular! +
    BigInt(usage.cached) * cached! +
    BigInt(usage.output) * output!
  );
}

function formatUsd(pico: bigint): string {
  const digits = pico.toString().padStart(13, '0');
  return `${digits.slice(0, -12)}.${digits.slice(-12)}`.replace(/0+$/, '').replace(/\.$/, '');
}

function readUsage(body: ApiResponse): Usage {
  if (!body.usage) throw new Error('API response has no token usage');
  const usage = {
    input: body.usage.input_tokens,
    cached: body.usage.input_tokens_details?.cached_tokens ?? 0,
    output: body.usage.output_tokens,
  };
  const valid = Object.values(usage).every((count) => Number.isInteger(count) && count >= 0);
  if (!valid || usage.cached > usage.input) throw new Error('API response has invalid token usage');
  return usage;
}

function readAnswer(body: ApiResponse): Pick<Result, 'answer' | 'status'> {
  const status = body.status ?? 'unknown';
  if (status !== 'completed') return { answer: null, status };
  const parts = (body.output ?? []).flatMap((item) => (item.type === 'message' ? (item.content ?? []) : []));
  if (parts.some((part) => part.type === 'refusal')) return { answer: null, status: 'refused' };
  const text = parts.map((part) => (part.type === 'output_text' ? (part.text ?? '') : '')).join('');
  return { answer: text.trim(), status };
}

async function requestLive(key: string, model: string, prompt: string, message: string): Promise<Result> {
  const started = performance.now();
  let response: Response;
  let raw: string;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, instructions: prompt, input: message, max_output_tokens: 64, store: false }),
      signal: AbortSignal.timeout(60_000),
    });
    raw = await response.text();
  } catch (error) {
    const { cause, message: reason } = error as Error;
    throw new Error(`Network error: ${cause instanceof Error ? cause.message : reason}`);
  }
  const latencyMs = performance.now() - started;
  if (!response.ok) throw new Error(`HTTP ${response.status} (${errorCode(raw)})`);
  const body = JSON.parse(raw) as ApiResponse;
  return { ...readAnswer(body), usage: readUsage(body), latencyMs, servedModel: body.model ?? null };
}

function errorCode(raw: string): string {
  try {
    const { error } = JSON.parse(raw);
    return error.code || error.type || 'unknown_error';
  } catch {
    return 'unknown_error';
  }
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

async function run(live: boolean, repeats: number) {
  const prompts = loadPrompts();
  const cases = loadCases();
  let model: string | null = null;
  let rateTexts = DEMO_RATES;
  let ask = async (version: Version, item: Case): Promise<Result> => ({
    answer: DEMO_OUTPUTS[version][item.id]!,
    status: 'fixture',
    usage: DEMO_USAGE[version],
    latencyMs: null,
    servedModel: null,
  });

  if (live) {
    const config = loadConfig();
    const key = config.OPENAI_API_KEY?.trim();
    const modelId = config.OPENAI_MODEL?.trim();
    if (!key) throw new Error('Missing OPENAI_API_KEY');
    if (!modelId || modelId === 'YOUR_MODEL_ID') throw new Error('Set OPENAI_MODEL to an accessible model ID');
    model = modelId;
    rateTexts = RATE_KEYS.map((name) => config[name]?.trim() ?? '');
    ask = (version, item) => requestLive(key, modelId, prompts[version], item.input);
  } else if (cases.some(({ id }) => VERSIONS.some((version) => !(id in DEMO_OUTPUTS[version])))) {
    throw new Error('Missing local fixtures; update DEMO_OUTPUTS or use live mode');
  }
  const rates = RATE_KEYS.map((name, i) => parseRate(rateTexts[i], name));

  const attempts = [];
  for (let repetition = 0; repetition < repeats; repetition++) {
    for (const [index, item] of cases.entries()) {
      const order = (repetition + index) % 2 === 0 ? VERSIONS : VERSIONS.toReversed();
      for (const version of order) {
        const result = await ask(version, item);
        const cost = price(result.usage, rates);
        attempts.push({ version, item, repetition: repetition + 1, result, cost, correct: result.answer === item.expected });
      }
    }
  }

  const summary: Record<string, object> = {};
  const lines: string[] = [];
  for (const version of VERSIONS) {
    const own = attempts.filter((attempt) => attempt.version === version);
    const correct = own.filter((attempt) => attempt.correct).length;
    const latency = median(own.flatMap(({ result }) => (result.latencyMs === null ? [] : [result.latencyMs])));
    const cost = own.reduce((total, attempt) => total + attempt.cost, 0n);
    summary[version] = {
      attempts: own.length,
      correct,
      accuracy: correct / own.length,
      median_latency_ms: latency,
      estimated_cost_usd: formatUsd(cost),
    };
    const percent = ((correct / own.length) * 100).toFixed(1);
    const latencyText = latency === null ? 'n/a' : `${latency.toFixed(1)} ms`;
    lines.push(
      `${version}: ${correct}/${own.length} (${percent}%) | median: ${latencyText} | estimated USD: ${Number(formatUsd(cost)).toFixed(6)}`,
    );
  }

  const report = {
    mode: live ? 'live' : 'offline',
    model,
    repeats,
    rates: Object.fromEntries(RATE_KEYS.map((name, i) => [name, rateTexts[i]])),
    summary,
    rows: attempts.map(({ version, item, repetition, result, cost, correct }) => ({
      case_id: item.id,
      version,
      repetition,
      expected: item.expected,
      answer: result.answer,
      status: result.status,
      correct,
      latency_ms: result.latencyMs,
      served_model: result.servedModel,
      input_tokens: result.usage.input,
      cached_input_tokens: result.usage.cached,
      output_tokens: result.usage.output,
      estimated_cost_usd: formatUsd(cost),
    })),
  };
  writeFileSync(join(ROOT, REPORT), `${JSON.stringify(report, null, 2)}\n`);
  console.log([...lines, `Report: ${REPORT}`].join('\n'));
}

try {
  const { values } = parseArgs({
    options: { live: { type: 'boolean', default: false }, repeats: { type: 'string', default: '1' } },
  });
  if (!/^[1-9]\d*$/.test(values.repeats)) throw new Error('--repeats must be at least 1');
  await run(values.live, Number(values.repeats));
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
