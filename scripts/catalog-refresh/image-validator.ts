import { ImageValidationResult } from './types';
import { runWithConcurrency } from './utils';

interface ImageValidatorOptions {
  timeoutMs?: number;
  retries?: number;
  concurrency?: number;
}

interface ValidationStats {
  validated: number;
  valid: number;
  invalid: number;
}

export class ImageValidator {
  private readonly timeoutMs: number;

  private readonly retries: number;

  private readonly concurrency: number;

  private readonly cache = new Map<string, ImageValidationResult>();

  private stats: ValidationStats = { validated: 0, valid: 0, invalid: 0 };

  constructor(options: ImageValidatorOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 7_000;
    this.retries = options.retries ?? 2;
    this.concurrency = options.concurrency ?? 20;
  }

  getStats(): ValidationStats {
    return { ...this.stats };
  }

  getCacheSnapshot(): ImageValidationResult[] {
    return Array.from(this.cache.values());
  }

  async validate(url: string): Promise<ImageValidationResult> {
    if (!url || !url.startsWith('http')) {
      const invalid: ImageValidationResult = {
        url,
        ok: false,
        status: null,
        contentType: null,
        method: 'NONE',
        reason: 'invalid_url',
      };
      return invalid;
    }

    const cached = this.cache.get(url);
    if (cached) return cached;

    const validation = await this.validateWithRetries(url);
    this.cache.set(url, validation);
    this.stats.validated += 1;
    if (validation.ok) {
      this.stats.valid += 1;
    } else {
      this.stats.invalid += 1;
    }
    return validation;
  }

  async validateMany(urls: string[]): Promise<ImageValidationResult[]> {
    const deduped = Array.from(new Set(urls.filter(Boolean)));
    return runWithConcurrency(deduped, this.concurrency, async (url) => this.validate(url));
  }

  private async validateWithRetries(url: string): Promise<ImageValidationResult> {
    let lastResult: ImageValidationResult | null = null;

    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        const headAttempt = await this.fetchWithMethod(url, 'HEAD');
        if (headAttempt.ok) return headAttempt;

        // Fallback a GET parcial porque algunos hosts bloquean HEAD.
        const getAttempt = await this.fetchWithMethod(url, 'GET');
        if (getAttempt.ok) return getAttempt;

        lastResult = getAttempt;
      } catch (error) {
        lastResult = {
          url,
          ok: false,
          status: null,
          contentType: null,
          method: 'NONE',
          reason: (error as Error).message || 'network_error',
        };
      }

      if (attempt < this.retries) {
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }

    return (
      lastResult ?? {
        url,
        ok: false,
        status: null,
        contentType: null,
        method: 'NONE',
        reason: 'unknown_error',
      }
    );
  }

  private async fetchWithMethod(
    url: string,
    method: 'HEAD' | 'GET',
  ): Promise<ImageValidationResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        redirect: 'follow',
        signal: controller.signal,
        headers:
          method === 'GET'
            ? {
                Range: 'bytes=0-2048',
                'User-Agent': 'FastGoCatalogRefresh/1.0',
              }
            : {
                'User-Agent': 'FastGoCatalogRefresh/1.0',
              },
      });

      const contentType = response.headers.get('content-type');
      const isImage = Boolean(contentType && contentType.toLowerCase().startsWith('image/'));

      if (!response.ok) {
        return {
          url,
          ok: false,
          status: response.status,
          contentType,
          method,
          reason: `http_${response.status}`,
        };
      }

      if (!isImage) {
        return {
          url,
          ok: false,
          status: response.status,
          contentType,
          method,
          reason: 'non_image_content_type',
        };
      }

      return {
        url,
        ok: true,
        status: response.status,
        contentType,
        method,
        reason: null,
      };
    } catch (error) {
      return {
        url,
        ok: false,
        status: null,
        contentType: null,
        method,
        reason:
          error instanceof Error && error.name === 'AbortError'
            ? 'timeout'
            : (error as Error).message || 'fetch_error',
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
