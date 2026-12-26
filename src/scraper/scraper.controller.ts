import {
  Controller,
  Get,
  Query,
  Post,
  Body,
  Param,
  UseGuards,
} from '@nestjs/common';
import { ApiKeyGuard } from '../security/api-key.guard';
import { ScraperService } from './scraper.service';
import { BusinessService, BusinessFilters } from './business.service';

/**
 * ScraperController handles HTTP requests for scraping business information.
 * This controller provides endpoints to scrape and retrieve business data
 * based on various search criteria like business type and location.
 */
@Controller('scraper')
@UseGuards(ApiKeyGuard)
export class ScraperController {
  /**
   * Constructor injects the ScraperService and BusinessService dependencies
   * @param scraperService - Service that handles the business logic for scraping
   * @param businessService - Service that handles database operations for businesses
   */
  constructor(
    private readonly scraperService: ScraperService,
    private readonly businessService: BusinessService,
  ) {}

  /**
   * GET endpoint for scraping business information
   * Endpoint: GET /scraper/scrape
   *
   * This endpoint accepts query parameters to search for businesses:
   * - businessType: The type of business to search for (e.g., 'hospital', 'restaurant', 'gym')
   * - location: The location/area to search in (e.g., 'texas', 'new york', 'california')
   *
   * Example usage:
   * GET /scraper/scrape?businessType=hospital&location=texas
   * GET /scraper/scrape?businessType=restaurant&location=new%20york
   *
   * @param businessType - Optional query parameter specifying the type of business
   * @param location - Optional query parameter specifying the geographic location
   * @returns Promise containing the scraped business data
   */
  @Get('scrape')
  async scrapeBusinesses(
    @Query('businessType') businessType?: string,
    @Query('location') location?: string,
  ): Promise<object> {
    // Log the incoming request parameters for debugging
    console.log('Scrape request received:', {
      businessType,
      location,
      timestamp: new Date().toISOString(),
    });

    // Validate that at least a business and location are provided
    if (!businessType || !location) {
      // Return a helpful error message if no parameters are provided
      return {
        success: false,
        message:
          'Please a buisness type and location search parameter (businessType & location)',
        example: '/scraper/scrape?businessType=hospital&location=texas',
      };
    }

    try {
      // Call the service method to perform the actual scraping
      // The service will handle the business logic and data retrieval
      const results = await this.scraperService.scrapeBusinesses({
        businessType,
        location,
      });

      // Return the successful response with the scraped data
      return {
        success: true,
        query: {
          businessType: businessType || 'any',
          location: location || 'any',
        },
        count: results.length,
        data: results,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      // Handle any errors that occur during the scraping process
      console.error('Error in scrapeBusinesses controller:', error);

      // Type guard to safely access error message
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      // Return a user-friendly error response
      return {
        success: false,
        message: 'An error occurred while scraping businesses',
        error: errorMessage,
        query: {
          businessType,
          location,
        },
        timestamp: new Date().toISOString(),
      };
    }
  }

  /**
   * GET endpoint to browse and filter businesses in the database
   * Endpoint: GET /scraper/businesses
   * 
   * Supports query parameters for filtering and pagination:
   * - ?called=false - filter by call status (true/false)
   * - ?type=hospital - filter by business type
   * - ?state=TX - filter by state
   * - ?city=houston - filter by city
   * - ?search=medical - search in business names and descriptions
   * - ?limit=50 - number of results per page (default: 50)
   * - ?offset=0 - pagination offset (default: 0)
   * 
   * Examples:
   * GET /scraper/businesses?called=false&limit=20
   * GET /scraper/businesses?type=hospital&state=TX
   * GET /scraper/businesses?search=medical&called=false
   * 
   * @param called - Filter by call status
   * @param type - Filter by business type
   * @param state - Filter by state
   * @param city - Filter by city
   * @param search - Search term for business names/descriptions
   * @param limit - Number of results per page
   * @param offset - Pagination offset
   * @returns Object containing filtered businesses, pagination info
   */
  @Get('businesses')
  async getBusinesses(
    @Query('called') called?: string,
    @Query('type') type?: string,
    @Query('state') state?: string,
    @Query('city') city?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    try {
      // Parse query parameters
      const filters: BusinessFilters = {
        ...(called !== undefined && { called: called === 'true' }),
        ...(type && { type }),
        ...(state && { state }),
        ...(city && { city }),
        ...(search && { search }),
        ...(limit && { limit: parseInt(limit, 10) }),
        ...(offset && { offset: parseInt(offset, 10) }),
      };

      // Log the request for debugging
      console.log('Business browse request:', filters);

      // Get businesses from the database
      const result = await this.businessService.getBusinesses(filters);

      return {
        success: true,
        pagination: {
          total: result.total,
          offset: filters.offset || 0,
          limit: filters.limit || 50,
          hasMore: result.hasMore,
        },
        filters: {
          called: filters.called,
          type: filters.type,
          state: filters.state,
          city: filters.city,
          search: filters.search,
        },
        count: result.businesses.length,
        businesses: result.businesses.map(business => ({
          id: business.id,
          name: business.name,
          type: business.type,
          address: business.address,
          city: business.city,
          state: business.state,
          phone: business.phone,
          website: business.website,
          rating: business.rating,
          hours: business.hours,
          description: business.description,
          called: business.called,
          lastScrapedAt: business.lastScrapedAt,
          scrapedCount: business.scrapedCount,
        })),
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      // Type guard to safely access error message
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      return {
        success: false,
        message: 'Failed to retrieve businesses',
        error: errorMessage,
        timestamp: new Date().toISOString(),
      };
    }
  }

  /**
   * POST endpoint to mark a business as called
   * Endpoint: POST /scraper/businesses/:id/mark-called
   * 
   * @param id - Business ID to mark as called
   * @returns Object confirming the update
   */
  @Post('businesses/:id/mark-called')
  async markBusinessAsCalled(@Param('id') id: string) {
    try {
      const updatedBusiness = await this.businessService.markBusinessAsCalled(id);
      
      return {
        success: true,
        message: 'Business marked as called',
        business: {
          id: updatedBusiness.id,
          name: updatedBusiness.name,
          called: updatedBusiness.called,
        },
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      return {
        success: false,
        message: 'Failed to mark business as called',
        error: errorMessage,
        timestamp: new Date().toISOString(),
      };
    }
  }

  /**
   * POST endpoint to mark multiple businesses as called
   * Endpoint: POST /scraper/businesses/mark-called
   * 
   * @param body - Object containing array of business IDs
   * @returns Object confirming the bulk update
   */
  @Post('businesses/mark-called')
  async markMultipleBusinessesAsCalled(@Body() body: { businessIds: string[] }) {
    try {
      const result = await this.businessService.markMultipleBusinessesAsCalled(body.businessIds);
      
      return {
        success: true,
        message: `Marked ${result.count} businesses as called`,
        count: result.count,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      return {
        success: false,
        message: 'Failed to mark businesses as called',
        error: errorMessage,
        timestamp: new Date().toISOString(),
      };
    }
  }

  /**
   * GET endpoint to get call summary statistics
   * Endpoint: GET /scraper/call-summary
   * 
   * @returns Object containing call statistics
   */
  @Get('call-summary')
  async getCallSummary() {
    try {
      const summary = await this.businessService.getCallSummary();
      
      return {
        success: true,
        summary,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      return {
        success: false,
        message: 'Failed to retrieve call summary',
        error: errorMessage,
        timestamp: new Date().toISOString(),
      };
    }
  }

}
