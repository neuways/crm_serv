import { ILeadGenerationProvider } from "../providers/lead-provider.interface.js";
import { serpApiProvider } from "../providers/serpapi.provider.js";
import {
  LeadAutomationProviderId,
  ProviderAccountUsage,
  ProviderFetchParams,
  ProviderFetchResult,
  ProviderHealthCheckResult,
} from "../types/lead-automation.types.js";

/**
 * Provider registry & fetch facade.
 * To add future providers (Outscraper, Apify, etc.), register them here
 * implementing ILeadGenerationProvider without modifying CRM import/dedup logic.
 */
export class LeadFetchService {
  private readonly providers = new Map<string, ILeadGenerationProvider>();

  constructor(initialProviders: ILeadGenerationProvider[] = [serpApiProvider]) {
    for (const p of initialProviders) {
      this.providers.set(p.id, p);
    }
  }

  registerProvider(provider: ILeadGenerationProvider): void {
    this.providers.set(provider.id, provider);
  }

  getProvider(providerId: LeadAutomationProviderId | string): ILeadGenerationProvider {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unsupported lead automation provider: "${providerId}".`);
    }
    return provider;
  }

  listProviderIds(): string[] {
    return Array.from(this.providers.keys());
  }

  async fetch(
    providerId: LeadAutomationProviderId | string,
    params: ProviderFetchParams,
  ): Promise<ProviderFetchResult> {
    const provider = this.getProvider(providerId);
    return provider.fetchLeads(params);
  }

  async getUsage(
    providerId: LeadAutomationProviderId | string,
  ): Promise<ProviderAccountUsage> {
    return this.getProvider(providerId).getAccountUsage();
  }

  async healthCheck(
    providerId: LeadAutomationProviderId | string,
  ): Promise<ProviderHealthCheckResult> {
    return this.getProvider(providerId).healthCheck();
  }
}

export const leadFetchService = new LeadFetchService();
