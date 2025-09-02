import { Controller, Get, Query } from '@nestjs/common';
import { ScraperService } from './scraper.service';

/**
 * ScraperController handles HTTP requests for scraping business information.
 * This controller provides endpoints to scrape and retrieve business data
 * based on various search criteria like business type and location.
 */
@Controller('scraper')
export class ScraperController {
  /**
   * Constructor injects the ScraperService dependency
   * @param scraperService - Service that handles the business logic for scraping
   */
  constructor(private readonly scraperService: ScraperService) {}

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
}
