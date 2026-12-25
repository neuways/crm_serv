import {
  LeadAutomationProviderId,
  ProviderAccountUsage,
  ProviderFetchParams,
  ProviderFetchResult,
  ProviderHealthCheckResult,
} from "../types/lead-automation.types.js";

/**
 * Provider-agnostic interface enabling future lead generation APIs
 * (e.g. Outscraper, Apify) to plug in without changing CRM business logic.
 */
export interface ILeadGenerationProvider {
  readonly id: LeadAutomationProviderId | string;
  readonly displayName: string;

  /** Validates whether required credentials/settings exist without revealing secrets. */
  validateConfig(): { valid: boolean; reason?: string };

  /** Executes a single bounded search request and returns normalized business prospects. */
  fetchLeads(params: ProviderFetchParams): Promise<ProviderFetchResult>;

  /** Queries the provider's account/quota API without consuming search credits where supported. */
  getAccountUsage(): Promise<ProviderAccountUsage>;

  /** Runs a lightweight non-billable connectivity/config check. */
  healthCheck(): Promise<ProviderHealthCheckResult>;
}
