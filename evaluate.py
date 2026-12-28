import argparse
import json
import os
from decimal import Decimal, InvalidOperation
from pathlib import Path
from statistics import median
import sys
from time import perf_counter
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parent
REPORT = ROOT / 'report.json'
ENDPOINT = 'https://api.openai.com/v1/responses'
VERSIONS = ('A', 'B')
LABELS = {'billing', 'access', 'other'}
RATE_KEYS = (
    'INPUT_USD_PER_MTOK', 'CACHED_INPUT_USD_PER_MTOK', 'OUTPUT_USD_PER_MTOK',
)
DEMO_OUTPUTS = {
    'A': dict(c1='billing', c2='access', c3='other', c4='other', c5='other', c6='other'),
    'B': dict(c1='billing', c2='access', c3='other', c4='billing', c5='access', c6='other'),
}
DEMO_USAGE = {'A': (50, 0, 2), 'B': (100, 20, 2)}
DEMO_RATES = (Decimal('1'), Decimal('0.25'), Decimal('2'))


def load_json(name):
    return json.loads((ROOT / name).read_text(encoding='utf-8-sig'))


def load_config():
    values = {}
    path = ROOT / '.env'
    if path.exists():
        for line in path.read_text(encoding='utf-8-sig').splitlines():
            line = line.strip()
            if not line or line.startswith('#'):
                continue
            key, sep, value = line.partition('=')
            if not sep or not key.strip():
                raise ValueError('Invalid .env line; expected KEY=value')
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
                value = value[1:-1]
            values[key.strip()] = value
    values.update(os.environ)
    return values


def parse_rate(config, key):
    try:
        value = Decimal(config.get(key, ''))
    except InvalidOperation:
        raise ValueError(f'Invalid {key}') from None
    if not value.is_finite() or value < 0:
        raise ValueError(f'Invalid {key}')
    return value


def price(usage, rates):
    input_tokens, cached, output_tokens = usage
    regular_rate, cached_rate, output_rate = rates
    return ((input_tokens - cached) * regular_rate + cached * cached_rate
            + output_tokens * output_rate) / Decimal('1000000')


def read_usage(body):
    usage = body.get('usage')
    if not isinstance(usage, dict):
        raise ValueError('API response has no token usage')
    details = usage.get('input_tokens_details') or {}
    counts = (usage.get('input_tokens'), details.get('cached_tokens', 0),
              usage.get('output_tokens'))
    if any(type(count) is not int or count < 0 for count in counts) or counts[1] > counts[0]:
        raise ValueError('API response has invalid token usage')
    return counts


def read_answer(body):
    status = body.get('status', 'unknown')
    if status != 'completed':
        return None, status
    chunks = []
    for item in body.get('output', []):
        if item.get('type') != 'message':
            continue
        for part in item.get('content', []):
            if part.get('type') == 'refusal':
                return None, 'refused'
            if part.get('type') == 'output_text':
                chunks.append(part['text'])
    return ''.join(chunks).strip(), status


def request_live(key, model, prompt, message):
    payload = {'model': model, 'instructions': prompt, 'input': message,
               'max_output_tokens': 64, 'store': False}
    request = Request(
        ENDPOINT,
        data=json.dumps(payload).encode('utf-8'),
        headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'},
        method='POST',
    )
    started = perf_counter()
    try:
        with urlopen(request, timeout=60) as response:
            raw = response.read()
            elapsed = (perf_counter() - started) * 1000
    except HTTPError as exc:
        try:
            error = json.loads(exc.read()).get('error', {})
            code = error.get('code') or error.get('type') or 'unknown_error'
        except (ValueError, AttributeError):
            code = 'unknown_error'
        finally:
            exc.close()
        raise ValueError(f'HTTP {exc.code} ({code})') from None
    except URLError as exc:
        raise ValueError(f'Network error: {exc.reason}') from None
    body = json.loads(raw)
    answer, status = read_answer(body)
    return answer, status, read_usage(body), elapsed, body.get('model')


def summarize(rows):
    latencies = [row['latency_ms'] for row in rows if row['latency_ms'] is not None]
    correct = sum(row['correct'] for row in rows)
    return {
        'attempts': len(rows),
        'correct': correct,
        'accuracy': correct / len(rows),
        'median_latency_ms': median(latencies) if latencies else None,
        'estimated_cost_usd': format(sum(Decimal(row['estimated_cost_usd']) for row in rows), 'f'),
    }


def run(args):
    prompts = load_json('prompts.json')
    cases = load_json('cases.json')
    if not isinstance(prompts, dict) or any(
        not isinstance(prompts.get(version), str) or not prompts[version].strip()
        for version in VERSIONS
    ):
        raise ValueError('prompts.json must provide non-empty prompts A and B')
    if not isinstance(cases, list) or not cases:
        raise ValueError('cases.json must contain at least one case')
    ids = set()
    for case in cases:
        if (not isinstance(case, dict) or not isinstance(case.get('id'), str)
                or not case['id'] or not isinstance(case.get('input'), str)
                or not isinstance(case.get('expected'), str) or case['expected'] not in LABELS):
            raise ValueError('Each case needs an id, input, and valid expected label')
        if case['id'] in ids:
            raise ValueError(f'Duplicate case id: {case["id"]}')
        ids.add(case['id'])
    if args.live:
        config = load_config()
        key = config.get('OPENAI_API_KEY', '').strip()
        model = config.get('OPENAI_MODEL', '').strip()
        if not key:
            raise ValueError('Missing OPENAI_API_KEY')
        if not model or model == 'YOUR_MODEL_ID':
            raise ValueError('Set OPENAI_MODEL to an accessible model ID')
        rates = tuple(parse_rate(config, name) for name in RATE_KEYS)
    else:
        model = None
        rates = DEMO_RATES
        if any(ids.difference(DEMO_OUTPUTS[version]) for version in VERSIONS):
            raise ValueError('Missing local fixtures; update DEMO_OUTPUTS or use live mode')

    rows = []
    for repetition in range(args.repeats):
        for index, case in enumerate(cases):
            order = VERSIONS if (repetition + index) % 2 == 0 else VERSIONS[::-1]
            for version in order:
                if args.live:
                    answer, status, tokens, elapsed, served_model = request_live(
                        key, model, prompts[version], case['input'],
                    )
                else:
                    answer = DEMO_OUTPUTS[version][case['id']]
                    status, tokens, elapsed, served_model = 'fixture', DEMO_USAGE[version], None, None
                rows.append({
                    'case_id': case['id'], 'version': version, 'repetition': repetition + 1,
                    'expected': case['expected'], 'answer': answer, 'status': status,
                    'correct': answer == case['expected'], 'latency_ms': elapsed,
                    'served_model': served_model,
                    'input_tokens': tokens[0], 'cached_input_tokens': tokens[1],
                    'output_tokens': tokens[2],
                    'estimated_cost_usd': format(price(tokens, rates), 'f'),
                })
    summaries = {version: summarize([row for row in rows if row['version'] == version])
                 for version in VERSIONS}
    report = {'mode': 'live' if args.live else 'offline', 'model': model,
              'repeats': args.repeats, 'rates': dict(zip(RATE_KEYS, map(str, rates))),
              'summary': summaries, 'rows': rows}
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    for version, summary in summaries.items():
        latency = summary['median_latency_ms']
        latency_text = 'n/a' if latency is None else f'{latency:.1f} ms'
        cost = Decimal(summary['estimated_cost_usd'])
        print(f'{version}: {summary["correct"]}/{summary["attempts"]} '
              f'({summary["accuracy"]:.1%}) | median: {latency_text} | estimated USD: {cost:.6f}')
    print(f'Report: {REPORT.name}')


def main():
    parser = argparse.ArgumentParser(description='Compare two prompts on fixed labeled cases.')
    parser.add_argument('--live', action='store_true', help='Call the OpenAI Responses API')
    parser.add_argument('--repeats', type=int, default=1, help='Attempts per case and prompt')
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error('--repeats must be at least 1')
    try:
        run(args)
    except (OSError, ValueError) as exc:
        print(f'Error: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
