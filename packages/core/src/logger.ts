/** Minimal structured logger so the engine never depends on a logging library. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

/** Emits one JSON object per line on stdout/stderr — ready for log shippers. */
export function createJsonLogger(
  level: LogLevel = 'info',
  base: Record<string, unknown> = {},
): Logger {
  const emit = (logLevel: LogLevel, message: string, fields?: Record<string, unknown>): void => {
    if (LEVEL_ORDER[logLevel] < LEVEL_ORDER[level]) return;
    const line = JSON.stringify({
      level: logLevel,
      time: new Date().toISOString(),
      message,
      ...base,
      ...fields,
    });
    if (logLevel === 'error' || logLevel === 'warn') process.stderr.write(`${line}\n`);
    else process.stdout.write(`${line}\n`);
  };

  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    child: (fields) => createJsonLogger(level, { ...base, ...fields }),
  };
}
