import { toJson } from './json.ts';

export type LogLevel = 'info' | 'warning' | 'critical';
/** Named values only. Never pass a settings object or an error object: both can hold secrets. */
export type LogFields = Record<string, unknown>;
export type Logger = (level: LogLevel, event: string, fields?: LogFields) => void;

/** Writes one JSON line per event to stdout. */
export const logToStdout: Logger = (level, event, fields = {}) => {
  process.stdout.write(`${toJson({ time: new Date().toISOString(), level, event, ...fields })}\n`);
};
