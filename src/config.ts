export interface Config {
  apiUrl: string; token?: string; jwtSecret?: string;
  timeoutMs: number; readRpm: number; writeRpm: number;
}
export function loadConfig(env = process.env): Config {
  return {
    apiUrl: (env.QUICKBITE_API_URL ?? "http://localhost:4000").replace(/\/$/, ""),
    token: env.QUICKBITE_TOKEN,
    jwtSecret: env.QUICKBITE_JWT_SECRET,
    timeoutMs: Number(env.QUICKBITE_TIMEOUT_MS ?? 8000),
    readRpm: Number(env.QUICKBITE_READ_RPM ?? 60),
    writeRpm: Number(env.QUICKBITE_WRITE_RPM ?? 10),
  };
}
