export const TASKS = [
  {
    id: 't01',
    file: 'src/parse-config.ts',
    prompt: 'Implement src/parse-config.ts exporting interface Config { host: string; port: number; debug: boolean } and function parseConfig(text: string): Config. Input can be JSON or lines of key=value; support # comments and blank lines; validate host is non-empty and port is an integer 1..65535, otherwise throw Error with a descriptive message.',
  },
  {
    id: 't02',
    file: 'src/invoice.ts',
    prompt: 'Implement src/invoice.ts exporting calculateInvoice(items: { name: string; price: number; qty: number; category: string }[], options: { discountPercent?: number; taxPercent?: number; coupon?: string }): { subtotal: number; discount: number; tax: number; total: number }. Round totals to 2 decimals; reject negative price/qty; coupon SAVE10 subtracts 10; reject invalid options with Error.',
  },
  {
    id: 't03',
    file: 'src/retry.ts',
    prompt: 'Implement src/retry.ts exporting async function withRetry<T>(fn: () => Promise<T>, opts?: { retries?: number; baseDelayMs?: number; maxDelayMs?: number }): Promise<T>. Defaults: retries 3, baseDelayMs 50, maxDelayMs 2000. Retry rejections with exponential backoff plus jitter capped by maxDelayMs; rethrow the last error; validate options.',
  },
  {
    id: 't04',
    file: 'src/csv.ts',
    prompt: 'Implement src/csv.ts exporting parseCsv(text: string, options?: { delimiter?: string; header?: boolean }): string[][] | Record<string, string>[]. Support quoted fields, doubled quotes inside quotes, CRLF and LF, and skip blank lines. When header is true, use the first row as field names and return objects. Throw Error on an unclosed quote or invalid delimiter.',
  },
  {
    id: 't05',
    file: 'src/path-utils.ts',
    prompt: 'Implement src/path-utils.ts exporting normalizePath(input: string): string and joinPath(...parts: string[]): string. Normalize duplicate slashes, "." and ".." segments, preserve a leading slash, and throw Error if ".." would escape the root. joinPath normalizes the joined result.',
  },
  {
    id: 't06',
    file: 'src/semver.ts',
    prompt: 'Implement src/semver.ts exporting parseVersion(v: string): { major: number; minor: number; patch: number; prerelease: string[] }, compareVersions(a: string, b: string): number, and satisfies(version: string, range: string): boolean. Validate versions strictly. Support ranges with =, >, >=, <, <=, ^, ~, *, and whitespace-separated comparators (AND). Throw Error on invalid input.',
  },
  {
    id: 't07',
    file: 'src/rate-limiter.ts',
    prompt: 'Implement src/rate-limiter.ts exporting class TokenBucket with constructor(capacity: number, refillPerSecond: number, now?: () => number), allow(cost?: number): boolean, and remaining(): number. Validate positive capacity/refill; refill tokens by elapsed time up to capacity; reject invalid cost.',
  },
  {
    id: 't08',
    file: 'src/event-emitter.ts',
    prompt: 'Implement src/event-emitter.ts exporting class EventEmitter<Events extends Record<string, unknown[]>> with on<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): () => void, once(...), off(...), and emit<K extends keyof Events>(event: K, ...args: Events[K]): boolean. Emitting with no listeners returns false; listeners added/removed during emit are handled safely.',
  },
  {
    id: 't09',
    file: 'src/lru-cache.ts',
    prompt: 'Implement src/lru-cache.ts exporting class LRUCache<K, V> with constructor(maxSize: number, ttlMs?: number), get(key: K): V | undefined, set(key: K, value: V): void, has(key: K): boolean, delete(key: K): boolean, clear(): void, and size(): number. Evict least-recently-used entries beyond maxSize; expire entries after ttlMs; validate maxSize is a positive integer.',
  },
  {
    id: 't10',
    file: 'src/deep-merge.ts',
    prompt: 'Implement src/deep-merge.ts exporting deepMerge(target: Record<string, unknown>, source: Record<string, unknown>, options?: { concatArrays?: boolean }): Record<string, unknown>. Recursively merge plain objects, replace non-plain values, replace arrays by default or concatenate with concatArrays, and throw Error on circular references.',
  },
  {
    id: 't11',
    file: 'src/validate.ts',
    prompt: 'Implement src/validate.ts exporting type FieldSchema = { type: "string" | "number" | "boolean" | "string[]"; required?: boolean; min?: number; max?: number; pattern?: string } and function validateRecord(record: Record<string, unknown>, schema: Record<string, FieldSchema>): string[]. Return human-readable error strings for missing required fields, wrong types, numeric/string/array length min/max, and pattern mismatches; validate the schema shape and throw Error if it is invalid.',
  },
  {
    id: 't12',
    file: 'src/line-diff.ts',
    prompt: 'Implement src/line-diff.ts exporting diffLines(a: string, b: string): Array<{ op: "equal" | "insert" | "delete"; text: string }>. Use an LCS-based line diff that preserves line text without newline characters. Throw Error if either input is not a string.',
  },
  {
    id: 't13',
    file: 'src/expression.ts',
    prompt: 'Implement src/expression.ts exporting evaluateExpression(input: string): number. Support + - * /, parentheses, decimal numbers, unary plus/minus, and whitespace with standard precedence. Throw Error for invalid syntax or division by zero.',
  },
  {
    id: 't14',
    file: 'src/batch.ts',
    prompt: 'Implement src/batch.ts exporting async function processInBatches<T, R>(items: T[], batchSize: number, worker: (item: T) => Promise<R>, options?: { stopOnError?: boolean }): Promise<Array<{ index: number; ok: boolean; value?: R; error?: Error }>>. Validate batchSize is a positive integer; process inputs in batches, keep original index order, and stop processing remaining items when stopOnError is true and a worker rejects.',
  },
  {
    id: 't15',
    file: 'src/state-machine.ts',
    prompt: 'Implement src/state-machine.ts exporting function createStateMachine(config: { initial: string; states: Record<string, { on?: Record<string, string> }> }): { state: () => string; can: (event: string) => boolean; send: (event: string) => void; reset: () => void }. Validate the initial state exists, transitions point to known states, and throw Error on unknown events.',
  },
  {
    id: 't16',
    file: 'src/template.ts',
    prompt: 'Implement src/template.ts exporting renderTemplate(template: string, data: Record<string, unknown>): string. Support {{key}} interpolation with HTML escaping, {{#if key}}...{{/if}} truthy blocks, and nested blocks. Throw Error for missing keys or unmatched block tags.',
  },
  {
    id: 't17',
    file: 'src/query.ts',
    prompt: 'Implement src/query.ts exporting parseQueryString(query: string): Record<string, string | string[]> and buildQueryString(params: Record<string, string | string[] | undefined | null>): string. Handle a leading "?", URL decoding, "+" as space, repeated keys as arrays, and skip undefined/null values. Throw Error on malformed percent-encoding.',
  },
  {
    id: 't18',
    file: 'src/log-filter.ts',
    prompt: 'Implement src/log-filter.ts exporting type LogLevel = "debug" | "info" | "warn" | "error" and filterLogs(lines: string[], filters: { level?: LogLevel; minLevel?: LogLevel; contains?: string; since?: string; until?: string }): string[]. Each matching line has the form "<ISO timestamp> <LEVEL> <message>"; keep malformed lines skipped, filter level/minLevel/contains and inclusive ISO timestamp bounds, and throw Error on invalid filter values.',
  },
  {
    id: 't19',
    file: 'src/matrix.ts',
    prompt: 'Implement src/matrix.ts exporting type Matrix = number[][], transpose(m: Matrix): Matrix, multiplyMatrices(a: Matrix, b: Matrix): Matrix, and identity(n: number): Matrix. Validate rectangular finite matrices and compatible dimensions; throw Error otherwise.',
  },
  {
    id: 't20',
    file: 'src/scheduler.ts',
    prompt: 'Implement src/scheduler.ts exporting validateCron(expr: string): void and nextRun(expr: string, from: Date): Date. Support five cron fields (minute hour day-of-month month day-of-week) with *, numbers, comma lists, ranges, and steps, plus standard month/weekday names. Find the next matching minute strictly after from, throw Error on invalid expressions or if no run exists within 5 years.',
  },
];
