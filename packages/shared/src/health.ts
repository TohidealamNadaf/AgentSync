export type ServiceStatus = 'ok' | 'degraded';

export type DependencyStatus = 'up' | 'down';

export interface ServerHealthCheck {
  status: 'up';
}

export interface RedisHealthCheck {
  status: DependencyStatus;
  latencyMs: number | null;
  error?: string;
}

export interface HealthResponse {
  status: ServiceStatus;
  service: string;
  timestamp: string;
  uptimeSeconds: number;
  checks: {
    server: ServerHealthCheck;
    redis: RedisHealthCheck;
  };
}

export interface ErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}
