import { ProfileGenerator, type ProfileResult, type ProfileType } from './profiles.js';
import type { MeasurementResult } from './tokenizer-measurement.js';
import type { LunumRecord } from './types.js';
import { getProfileForModel, listSupportedFamilies, type ModelRendererProfile, type ProfileSelectionRejection } from './model-renderer-profiles.js';

export interface ProfileSelectionResult {
  modelId: string;
  recommendedProfile: ProfileType;
  confidence: number;
  tokenCounts: Record<ProfileType, number>;
  /** Token reduction relative to the safe renderer output. */
  reduction: Record<ProfileType, number>;
  preservation: Record<ProfileType, number>;
  rationale: string;
  warnings: string[];
}

export interface ModelProfileRecommendation {
  modelId: string;
  bestProfile: ProfileType;
  bestTokenCount: number;
  safeTokenCount: number;
  reductionRatio: number;
  preservationScore: number;
  notes: string;
}

/**
 * Fallback policy for handling missing or unsupported renderer profiles.
 */
export enum ProfileFallbackPolicy {
  /** Reject with error if profile not found */
  STRICT = 'strict',
  /** Fall back to default profile (safe) */
  DEFAULT = 'default',
  /** Fall back to most compatible profile */
  COMPATIBLE = 'compatible',
}

export class ProfileSelector {
  private readonly profileGenerator = new ProfileGenerator();
  private readonly measurements = new Map<string, MeasurementResult[]>();
  private readonly recommendations = new Map<string, ProfileSelectionResult>();
  private fallbackPolicy: ProfileFallbackPolicy = ProfileFallbackPolicy.DEFAULT;

  selectProfile(record: LunumRecord, modelId?: string): ProfileSelectionResult {
    const safeResult = this.profileGenerator.profileSafe(record);
    const shortResult = this.profileGenerator.profileShort(record);
    const tightResult = this.profileGenerator.profileTight(record);

    const tokenCounts: Record<ProfileType, number> = {
      safe: safeResult.profiledTokens,
      short: shortResult.profiledTokens,
      tight: tightResult.profiledTokens,
    };
    const safeTokens = tokenCounts.safe;
    const reduction: Record<ProfileType, number> = {
      safe: 0,
      short: Number.isFinite(safeTokens) && safeTokens > 0 ? (safeTokens - tokenCounts.short) / safeTokens : 0,
      tight: Number.isFinite(safeTokens) && safeTokens > 0 ? (safeTokens - tokenCounts.tight) / safeTokens : 0,
    };
    const preservation: Record<ProfileType, number> = {
      safe: safeResult.preservation,
      short: shortResult.preservation,
      tight: tightResult.preservation,
    };

    const recommendedProfile = this.determineBestProfile(
      safeResult,
      shortResult,
      tightResult,
      reduction,
      modelId,
    );
    const result: ProfileSelectionResult = {
      modelId: modelId ?? 'generic',
      recommendedProfile,
      confidence: this.calculateConfidence(preservation, recommendedProfile),
      tokenCounts,
      reduction,
      preservation,
      rationale: this.buildRationale(recommendedProfile, tokenCounts, reduction, preservation, modelId),
      warnings: this.collectWarnings(safeResult, shortResult, tightResult),
    };

    if (modelId) {
      this.recommendations.set(modelId, result);
      const existing = this.measurements.get(modelId) ?? [];
      existing.push({
        record,
        results: [
          { tokenizer: 'safe', tokens: tokenCounts.safe },
          { tokenizer: 'short', tokens: tokenCounts.short },
          { tokenizer: 'tight', tokens: tokenCounts.tight },
        ],
        averageTokens: (tokenCounts.safe + tokenCounts.short + tokenCounts.tight) / 3,
        minTokens: Math.min(tokenCounts.safe, tokenCounts.short, tokenCounts.tight),
        maxTokens: Math.max(tokenCounts.safe, tokenCounts.short, tokenCounts.tight),
        timestamp: Date.now(),
      });
      this.measurements.set(modelId, existing);
    }

    return result;
  }

  getRecommendation(modelId: string): ProfileSelectionResult | undefined {
    return this.recommendations.get(modelId);
  }

  getMeasurements(modelId: string): MeasurementResult[] {
    return this.measurements.get(modelId) ?? [];
  }

  getAggregateStats(): {
    totalModels: number;
    totalMeasurements: number;
    profileDistribution: Record<ProfileType, number>;
    averageTokenCount: number;
  } {
    const profileDistribution: Record<ProfileType, number> = { safe: 0, short: 0, tight: 0 };
    let totalTokenCount = 0;

    for (const recommendation of this.recommendations.values()) {
      profileDistribution[recommendation.recommendedProfile] += 1;
      totalTokenCount += recommendation.tokenCounts[recommendation.recommendedProfile];
    }

    return {
      totalModels: this.recommendations.size,
      totalMeasurements: [...this.measurements.values()].reduce((sum, values) => sum + values.length, 0),
      profileDistribution,
      averageTokenCount: this.recommendations.size > 0 ? totalTokenCount / this.recommendations.size : 0,
    };
  }

  /**
   * Set the fallback policy for handling missing or unsupported profiles.
   */
  setFallbackPolicy(policy: ProfileFallbackPolicy): void {
    this.fallbackPolicy = policy;
  }

  /**
   * Get the current fallback policy.
   */
  getFallbackPolicy(): ProfileFallbackPolicy {
    return this.fallbackPolicy;
  }

  /**
   * Validate that a model environment is supported.
   * Throws ProfileSelectionRejection if invalid.
   */
  validateEnvironment(modelId: string | undefined, requestedProfile?: ProfileType): void {
    if (!modelId) {
      return; // Generic models are always allowed
    }

    const profile = getProfileForModel(modelId);
    if (!profile) {
      throw {
        kind: 'rejection',
        reason: `Unknown model: ${modelId}. Supported families: ${listSupportedFamilies().join(', ')}`,
        modelId,
      } as ProfileSelectionRejection;
    }

    if (requestedProfile && !profile.acceptedProfiles.includes(requestedProfile)) {
      throw {
        kind: 'rejection',
        reason: `Profile '${requestedProfile}' not supported for model ${modelId}. Accepted: ${profile.acceptedProfiles.join(', ')}`,
        modelId,
        environment: `profile:${requestedProfile}`,
      } as ProfileSelectionRejection;
    }
  }

  /**
   * Select profile with strict validation that rejects unknown environments.
   * Throws ProfileSelectionRejection in STRICT mode, otherwise applies fallback policy.
   */
  selectProfileWithValidation(
    record: LunumRecord,
    modelId: string | undefined,
    requestedProfile?: ProfileType,
  ): ProfileSelectionResult | ProfileSelectionRejection {
    try {
      this.validateEnvironment(modelId, requestedProfile);
    } catch (error) {
      const rejection = error as ProfileSelectionRejection;
      if (this.fallbackPolicy === ProfileFallbackPolicy.STRICT) {
        throw rejection;
      }

      // Apply fallback policy
      if (this.fallbackPolicy === ProfileFallbackPolicy.DEFAULT) {
        return this.selectProfile(record, modelId);
      }

      if (this.fallbackPolicy === ProfileFallbackPolicy.COMPATIBLE) {
        if (modelId) {
          const profile = getProfileForModel(modelId);
          if (profile) {
            return this.selectProfile(record, modelId);
          }
        }
        return this.selectProfile(record);
      }
    }

    return this.selectProfile(record, modelId);
  }

  /**
   * Get model profile details if available.
   */
  getModelProfile(modelId: string): ModelRendererProfile | undefined {
    return getProfileForModel(modelId);
  }

  private determineBestProfile(
    safe: ProfileResult,
    short: ProfileResult,
    tight: ProfileResult,
    reduction: Record<ProfileType, number>,
    modelId?: string,
  ): ProfileType {
    if (modelId && this.isSmallModel(modelId)) {
      if (short.preservation >= 0.8) return 'short';
      if (tight.preservation >= 0.7) return 'tight';
      return 'safe';
    }

    if (modelId && this.isLargeModel(modelId)) {
      if (safe.preservation >= 0.95) return 'safe';
      if (short.preservation >= 0.9) return 'short';
      return 'safe';
    }

    if (short.preservation >= 0.9 && reduction.short >= 0.2) return 'short';
    if (safe.preservation >= 0.95) return 'safe';
    if (tight.preservation >= 0.9 && reduction.tight > reduction.short) return 'tight';
    return 'short';
  }

  private calculateConfidence(
    preservation: Record<ProfileType, number>,
    recommendedProfile: ProfileType,
  ): number {
    const recommended = preservation[recommendedProfile];
    const alternatives = Object.entries(preservation)
      .filter(([profile]) => profile !== recommendedProfile)
      .map(([, value]) => value);
    const weakestAlternative = alternatives.length > 0 ? Math.min(...alternatives) : 0;
    const raw = ((recommended - weakestAlternative) * 2 + recommended) / 2;
    return Number.isFinite(raw) ? Math.min(1, Math.max(0.5, raw)) : 0.5;
  }

  private buildRationale(
    profile: ProfileType,
    tokenCounts: Record<ProfileType, number>,
    reduction: Record<ProfileType, number>,
    preservation: Record<ProfileType, number>,
    modelId?: string,
  ): string {
    const parts: string[] = [];
    if (modelId) parts.push(`Model: ${modelId}`);
    parts.push(`Profile: ${profile}`);
    parts.push(`Tokens: ${tokenCounts[profile]}`);
    parts.push(`Preservation: ${preservation[profile].toFixed(2)}`);
    if (reduction.short > 0) parts.push(`Short reduction: ${(reduction.short * 100).toFixed(0)}%`);
    if (reduction.tight > 0) parts.push(`Tight reduction: ${(reduction.tight * 100).toFixed(0)}%`);
    return parts.join(' | ');
  }

  private collectWarnings(safe: ProfileResult, short: ProfileResult, tight: ProfileResult): string[] {
    return [...new Set([
      ...(safe.warnings ?? []),
      ...(short.warnings ?? []),
      ...(tight.warnings ?? []),
    ])];
  }

  private isSmallModel(modelId: string): boolean {
    const patterns = ['8b', '7b', '3b', '1.5b', '1b', 'small', 'mini'];
    return patterns.some((pattern) => modelId.toLowerCase().includes(pattern));
  }

  private isLargeModel(modelId: string): boolean {
    const patterns = ['70b', '65b', '40b', '34b', 'large', 'xl', 'max'];
    return patterns.some((pattern) => modelId.toLowerCase().includes(pattern));
  }
}

export const profileSelectorExports = [ProfileSelector, ProfileFallbackPolicy] as const;
