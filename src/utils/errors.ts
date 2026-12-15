/**
 * Custom error types for Neo MCP Server
 * Provides specialized error classes for different categories of errors
 */

export enum ErrorType {
  VALIDATION_ERROR = 'ValidationError',
  CONTRACT_ERROR = 'ContractError',
  TRANSACTION_ERROR = 'TransactionError',
  NETWORK_ERROR = 'NetworkError',
  RATE_LIMIT_ERROR = 'RateLimitError',
  WALLET_ERROR = 'WalletError',
  INTERNAL_ERROR = 'InternalError'
}

/**
 * Base error class for all Neo MCP errors
 */
export class NeoMcpError extends Error {
  public readonly type: ErrorType;
  public readonly details?: Record<string, any>;

  constructor(message: string, type: ErrorType, details?: Record<string, any>) {
    super(message);
    this.name = 'NeoMcpError';
    this.type = type;
    this.details = details;

    // Capture stack trace
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, NeoMcpError);
    }
  }

  /**
   * Convert to a format suitable for API responses
   */
  toResponse(): Record<string, any> {
    return {
      error: {
        type: this.type,
        message: this.message,
        details: this.details
      }
    };
  }
}

/**
 * Error for invalid input parameters
 */
export class ValidationError extends NeoMcpError {
  constructor(message: string, details?: Record<string, any>) {
    super(message, ErrorType.VALIDATION_ERROR, details);
    this.name = 'ValidationError';
  }
}

// Only a locally identified pagination failure may ask a client to discard rows.
export class BalanceSnapshotError extends ValidationError {
  constructor(
    public readonly category: 'balance_snapshot_changed' | 'balance_snapshot_unavailable',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Error for smart contract execution issues
 */
export class ContractError extends NeoMcpError {
  constructor(message: string, details?: Record<string, any>) {
    super(message, ErrorType.CONTRACT_ERROR, details);
    this.name = 'ContractError';
  }
}

/**
 * Error for transaction creation, signing, or submission issues
 */
export class TransactionError extends NeoMcpError {
  constructor(message: string, details?: Record<string, any>) {
    super(message, ErrorType.TRANSACTION_ERROR, details);
    this.name = 'TransactionError';
  }
}

/**
 * Error for network connectivity issues
 */
export class NetworkError extends NeoMcpError {
  constructor(message: string, details?: Record<string, any>) {
    super(message, ErrorType.NETWORK_ERROR, details);
    this.name = 'NetworkError';
  }
}

/**
 * Error for rate limiting
 */
export class RateLimitError extends NeoMcpError {
  constructor(message: string, details?: Record<string, any>) {
    super(message, ErrorType.RATE_LIMIT_ERROR, details);
    this.name = 'RateLimitError';
  }
}

/**
 * Error for wallet-related issues
 */
export class WalletError extends NeoMcpError {
  constructor(message: string, details?: Record<string, any>) {
    super(message, ErrorType.WALLET_ERROR, details);
    this.name = 'WalletError';
  }
}

/**
 * Error for internal server issues
 */
export class InternalError extends NeoMcpError {
  constructor(message: string, details?: Record<string, any>) {
    super(message, ErrorType.INTERNAL_ERROR, details);
    this.name = 'InternalError';
  }
}

const RELEASE_DECLARATION_ISSUES = new Set([
  'manifest_release_binding_mismatch', 'manifest_release_digest_mismatch',
  'manifest_app_id_missing', 'manifest_app_id_mismatch', 'manifest_version_missing',
  'manifest_version_mismatch', 'manifest_capabilities_mismatch', 'manifest_skills_mismatch',
]);

// Public catalog identity is independent of the failed release document.
// Never forward an upstream URL, response, action or user-supplied argument.
export class AppReleaseError extends Error {
  constructor(message: string, readonly catalogEntry?: {
    appId: string; kind: 'miniapps' | 'minigames'; name: string; version: string;
    releaseSha256?: string;
  }) {
    super(message);
  }

  static isDeclarationIssue(code: string): boolean {
    return RELEASE_DECLARATION_ISSUES.has(code);
  }

  // A retry hint permits a later read, never an automatic retry or launch.
  // Only an actual HTTP 429 establishes rate limiting.
  get feedback(): { reason: string; retryable: boolean } {
    const code = this.message;
    if (AppReleaseError.isDeclarationIssue(code)) return { reason: code, retryable: false };
    if (code === 'manifest_404' || code === 'manifest_410') return { reason: 'manifest_not_found', retryable: false };
    if (code === 'manifest_429') return { reason: 'manifest_rate_limited', retryable: true };
    if (code === 'manifest_unavailable' || code === 'manifest_408' || /^manifest_5\d{2}$/.test(code)) {
      return { reason: 'manifest_unavailable', retryable: true };
    }
    return { reason: 'manifest_unverified', retryable: false };
  }
}
