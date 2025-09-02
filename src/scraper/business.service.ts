import { Injectable } from '@nestjs/common';
import { Business, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';

/**
 * Interface for business data coming from scraper
 */
export interface ScrapedBusinessData {
  name: string;
  type: string;
  location: string; // This is the address field from scraper
  phone?: string;
  website?: string;
  rating?: number;
  hours?: string;
  description?: string;
  id?: string; // Google Place ID if available
  latitude?: string;
  longitude?: string;
  sourceQuery?: string;
}

/**
 * Interface for business filtering options
 */
export interface BusinessFilters {
  called?: boolean;
  type?: string;
  state?: string;
  city?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

/**
 * BusinessService handles database operations for businesses
 * including duplicate detection and prevention
 */
@Injectable()
export class BusinessService {
  constructor(private prisma: PrismaService) {}

  /**
   * Normalizes business name for consistent duplicate checking
   * Converts to lowercase, removes extra spaces, and common variations
   */
  private normalizeBusinessName(name: string): string {
    if (!name) return '';

    return (
      name
        .toLowerCase()
        .trim()
        // Remove common business suffixes that might vary
        .replace(
          /\b(inc|llc|corp|corporation|company|co|ltd|limited)\b\.?/g,
          '',
        )
        // Remove extra spaces and normalize punctuation
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );
  }

  /**
   * Normalizes address for consistent duplicate checking
   * Handles common address variations
   */
  private normalizeAddress(address: string): string {
    if (!address) return '';

    return (
      address
        .toLowerCase()
        .trim()
        // Normalize common abbreviations
        .replace(/\bstreet\b/g, 'st')
        .replace(/\bavenue\b/g, 'ave')
        .replace(/\bboulevard\b/g, 'blvd')
        .replace(/\bdrive\b/g, 'dr')
        .replace(/\broad\b/g, 'rd')
        .replace(/\blane\b/g, 'ln')
        .replace(/\bcourt\b/g, 'ct')
        .replace(/\bplace\b/g, 'pl')
        // Remove extra spaces and normalize punctuation
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );
  }

  /**
   * Normalizes phone number to digits only for duplicate checking
   */
  private normalizePhoneNumber(phone: string): string {
    if (!phone) return '';

    // Extract only digits
    const digitsOnly = phone.replace(/\D/g, '');

    // Remove country code if it's US (+1)
    if (digitsOnly.length === 11 && digitsOnly.startsWith('1')) {
      return digitsOnly.substring(1);
    }

    return digitsOnly;
  }

  /**
   * Extracts city and state from address string
   * This is a simple implementation - could be enhanced with geocoding
   */
  private extractCityState(address: string): { city?: string; state?: string } {
    if (!address) return {};

    // Look for patterns like "City, State" at the end of address
    const cityStatePattern = /,\s*([^,]+),\s*([A-Z]{2})\s*\d*$/i;
    const match = address.match(cityStatePattern);

    if (match) {
      return {
        city: match[1].trim(),
        state: match[2].toUpperCase(),
      };
    }

    // Fallback: look for just state at the end
    const statePattern = /,\s*([A-Z]{2})\s*\d*$/i;
    const stateMatch = address.match(statePattern);

    if (stateMatch) {
      return {
        state: stateMatch[1].toUpperCase(),
      };
    }

    return {};
  }

  /**
   * Checks if a business already exists in the database
   * Returns the existing business if found, null otherwise
   */
  async findExistingBusiness(
    businessData: ScrapedBusinessData,
  ): Promise<Business | null> {
    const normalizedName = this.normalizeBusinessName(businessData.name);
    const normalizedAddress = this.normalizeAddress(businessData.location);
    const normalizedPhone = businessData.phone
      ? this.normalizePhoneNumber(businessData.phone)
      : '';

    // Strategy 1: Check by normalized name + address combination
    if (normalizedName && normalizedAddress) {
      const existing = await this.prisma.business.findFirst({
        where: {
          normalizedName,
          normalizedAddress,
        },
      });

      if (existing) {
        console.log(
          `Found existing business by name+address: ${businessData.name}`,
        );
        return existing;
      }
    }

    // Strategy 2: Check by phone number (if available)
    if (normalizedPhone && normalizedPhone.length >= 10) {
      const existing = await this.prisma.business.findFirst({
        where: {
          normalizedPhone,
        },
      });

      if (existing) {
        console.log(
          `Found existing business by phone: ${businessData.name} (${businessData.phone})`,
        );
        return existing;
      }
    }

    // Strategy 3: Check by Google Place ID (if available)
    if (businessData.id) {
      const existing = await this.prisma.business.findFirst({
        where: {
          googlePlaceId: businessData.id,
        },
      });

      if (existing) {
        console.log(
          `Found existing business by Google Place ID: ${businessData.name}`,
        );
        return existing;
      }
    }

    return null;
  }

  /**
   * Saves a business to the database, handling duplicates appropriately
   * Returns the saved business and whether it was newly created
   */
  async saveBusiness(
    businessData: ScrapedBusinessData,
    options: {
      updateExisting?: boolean; // Whether to update existing businesses
      sourceQuery?: string; // The search query that found this business
    } = {},
  ): Promise<{ business: Business; wasCreated: boolean }> {
    const { updateExisting = true, sourceQuery } = options;

    // Check if business already exists
    const existing = await this.findExistingBusiness(businessData);

    if (existing) {
      if (updateExisting) {
        // Update existing business with new data
        const updated = await this.updateExistingBusiness(
          existing,
          businessData,
          sourceQuery,
        );
        console.log(`Updated existing business: ${businessData.name}`);
        return { business: updated, wasCreated: false };
      } else {
        // Just increment the scraped count and update last seen
        const updated = await this.prisma.business.update({
          where: { id: existing.id },
          data: {
            scrapedCount: { increment: 1 },
            lastScrapedAt: new Date(),
            sourceQuery: sourceQuery || existing.sourceQuery,
          },
        });
        console.log(`Skipped duplicate business: ${businessData.name}`);
        return { business: updated, wasCreated: false };
      }
    }

    // Create new business
    const newBusiness = await this.createNewBusiness(businessData, sourceQuery);
    console.log(`Created new business: ${businessData.name}`);
    return { business: newBusiness, wasCreated: true };
  }

  /**
   * Creates a new business in the database
   */
  private async createNewBusiness(
    businessData: ScrapedBusinessData,
    sourceQuery?: string,
  ): Promise<Business> {
    const normalizedName = this.normalizeBusinessName(businessData.name);
    const normalizedAddress = this.normalizeAddress(businessData.location);
    const normalizedPhone = businessData.phone
      ? this.normalizePhoneNumber(businessData.phone)
      : null;
    const { city, state } = this.extractCityState(businessData.location);

    const data: Prisma.BusinessCreateInput = {
      name: businessData.name,
      normalizedName,
      type: businessData.type,
      address: businessData.location,
      normalizedAddress: normalizedAddress || null,
      city,
      state,
      phone: businessData.phone,
      normalizedPhone,
      website: businessData.website,
      rating: businessData.rating,
      hours: businessData.hours,
      description: businessData.description,
      googlePlaceId: businessData.id,
      latitude: businessData.latitude,
      longitude: businessData.longitude,
      sourceQuery,
    };

    return await this.prisma.business.create({ data });
  }

  /**
   * Updates an existing business with new data
   */
  private async updateExistingBusiness(
    existing: Business,
    newData: ScrapedBusinessData,
    sourceQuery?: string,
  ): Promise<Business> {
    // Merge new data with existing, keeping existing data when new data is empty
    const updateData: Prisma.BusinessUpdateInput = {
      // Always update these tracking fields
      scrapedCount: { increment: 1 },
      lastScrapedAt: new Date(),
      sourceQuery: sourceQuery || existing.sourceQuery,

      // Update other fields only if new data is provided and different
      phone:
        newData.phone && newData.phone !== existing.phone
          ? newData.phone
          : existing.phone,
      normalizedPhone: newData.phone
        ? this.normalizePhoneNumber(newData.phone)
        : existing.normalizedPhone,
      website:
        newData.website && newData.website !== existing.website
          ? newData.website
          : existing.website,
      rating:
        newData.rating && newData.rating !== existing.rating
          ? newData.rating
          : existing.rating,
      hours:
        newData.hours && newData.hours !== existing.hours
          ? newData.hours
          : existing.hours,
      description:
        newData.description && newData.description !== existing.description
          ? newData.description
          : existing.description,
    };

    return await this.prisma.business.update({
      where: { id: existing.id },
      data: updateData,
    });
  }

  /**
   * Saves multiple businesses in a batch, handling duplicates efficiently
   */
  async saveBatchBusinesses(
    businesses: ScrapedBusinessData[],
    options: {
      updateExisting?: boolean;
      sourceQuery?: string;
    } = {},
  ): Promise<{
    saved: Business[];
    created: number;
    updated: number;
    skipped: number;
  }> {
    const results = {
      saved: [] as Business[],
      created: 0,
      updated: 0,
      skipped: 0,
    };

    console.log(
      `Processing ${businesses.length} businesses for database storage...`,
    );

    for (const businessData of businesses) {
      try {
        const { business, wasCreated } = await this.saveBusiness(
          businessData,
          options,
        );
        results.saved.push(business);

        if (wasCreated) {
          results.created++;
        } else {
          if (options.updateExisting !== false) {
            results.updated++;
          } else {
            results.skipped++;
          }
        }
      } catch (error) {
        console.error(`Error saving business ${businessData.name}:`, error);
        // Continue with other businesses instead of failing the entire batch
      }
    }

    console.log(
      `Batch processing complete: ${results.created} created, ${results.updated} updated, ${results.skipped} skipped`,
    );
    return results;
  }

  /**
   * Gets businesses from the database with filtering and pagination
   */
  async getBusinesses(filters: BusinessFilters = {}): Promise<{
    businesses: Business[];
    total: number;
    hasMore: boolean;
  }> {
    const {
      called,
      type,
      state,
      city,
      search,
      limit = 50,
      offset = 0,
    } = filters;

    // Build the where clause for filtering
    const where: Prisma.BusinessWhereInput = {
      // Filter by call status if specified
      ...(called !== undefined && { called }),

      // Filter by business type if specified
      ...(type && { type: { contains: type, mode: 'insensitive' } }),

      // Filter by state if specified
      ...(state && { state: { equals: state, mode: 'insensitive' } }),

      // Filter by city if specified
      ...(city && { city: { contains: city, mode: 'insensitive' } }),

      // Search in business name if specified
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { normalizedName: { contains: search.toLowerCase() } },
          { description: { contains: search, mode: 'insensitive' } },
        ],
      }),

      // Only include active businesses
      isActive: true,
    };

    // Get businesses and total count in parallel
    const [businesses, total] = await Promise.all([
      this.prisma.business.findMany({
        where,
        orderBy: [
          { called: 'asc' }, // Uncalled businesses first
          { lastScrapedAt: 'desc' }, // Then by most recently scraped
        ],
        take: limit,
        skip: offset,
      }),
      this.prisma.business.count({ where }),
    ]);

    return {
      businesses,
      total,
      hasMore: total > offset + businesses.length,
    };
  }

  /**
   * Marks a business as called
   */
  async markBusinessAsCalled(businessId: string): Promise<Business> {
    return this.prisma.business.update({
      where: { id: businessId },
      data: {
        called: true,
        updatedAt: new Date(),
      },
    });
  }

  /**
   * Marks multiple businesses as called
   */
  async markMultipleBusinessesAsCalled(
    businessIds: string[],
  ): Promise<{ count: number }> {
    const result = await this.prisma.business.updateMany({
      where: {
        id: { in: businessIds },
      },
      data: {
        called: true,
        updatedAt: new Date(),
      },
    });

    return { count: result.count };
  }

  /**
   * Gets a summary of call status
   */
  async getCallSummary(): Promise<{
    totalBusinesses: number;
    calledBusinesses: number;
    uncalledBusinesses: number;
    callRate: number;
  }> {
    const [total, called] = await Promise.all([
      this.prisma.business.count({ where: { isActive: true } }),
      this.prisma.business.count({ where: { isActive: true, called: true } }),
    ]);

    const uncalled = total - called;
    const callRate = total > 0 ? (called / total) * 100 : 0;

    return {
      totalBusinesses: total,
      calledBusinesses: called,
      uncalledBusinesses: uncalled,
      callRate: Math.round(callRate * 100) / 100, // Round to 2 decimal places
    };
  }
}
