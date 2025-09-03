/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-call */
import { Injectable } from '@nestjs/common';
import { Browser, Page } from 'puppeteer';
import { BusinessService, ScrapedBusinessData } from './business.service';
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');

puppeteer.use(StealthPlugin());
/**
 * Interface defining the structure of search parameters
 * for the scraping operations
 */
interface ScrapeParams {
  businessType?: string; // Type of business to search for
  location?: string; // Geographic location for the search
}

/**
 * Interface defining the structure of a scraped business result
 * This will be expanded as we implement actual scraping logic
 */
interface BusinessResult {
  id?: string; // Unique identifier for the business
  name: string; // Business name
  type: string; // Type/category of business
  location: string; // Business location/address
  phone?: string; // Contact phone number
  website?: string; // Business website URL
  rating?: number; // Business rating (if available)
  hours?: string; // Business hours
  description?: string; // Brief description of the business
}

/**
 * ScraperService handles the business logic for scraping business information
 * from various sources. This service will be responsible for:
 * - Fetching business data from external APIs or web scraping
 * - Processing and normalizing the scraped data
 * - Caching results to improve performance
 * - Handling rate limiting and retry logic
 */
@Injectable()
export class ScraperService {
  /**
   * Constructor for the ScraperService
   * Injects BusinessService for database operations and duplicate handling
   */
  constructor(private readonly businessService: BusinessService) {
    // Initialize any required services or configurations
    console.log('ScraperService initialized with database integration');
  }

  /**
   * Launches browser with fallback strategy for different deployment environments
   * Tries multiple configurations to ensure compatibility across platforms
   */
  private async launchBrowserWithFallback(): Promise<Browser> {
    const isProduction = process.env.NODE_ENV === 'production';
    
    // Get custom args from environment variable if set
    const customArgs = process.env.PUPPETEER_ARGS ? 
      process.env.PUPPETEER_ARGS.split(',').map(arg => arg.trim()) : [];

    // Base arguments that work in most environments
    const baseArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--disable-extensions',
      '--disable-default-apps',
    ];

    // Production-specific arguments for container environments
    const productionArgs = [
      ...baseArgs,
      '--single-process',
      '--no-zygote',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=TranslateUI,VizDisplayCompositor',
      '--memory-pressure-off',
    ];

    // Development arguments
    const developmentArgs = [
      ...baseArgs,
      '--disable-accelerated-2d-canvas',
      '--disable-translate',
      '--disable-device-discovery-notifications',
      '--disable-software-rasterizer',
      '--disable-ipc-flooding-protection',
      '--disable-web-security',
    ];

    const argsToUse = customArgs.length > 0 ? customArgs :
                      isProduction ? productionArgs : developmentArgs;

    const launchOptions = {
      headless: true,
      args: argsToUse,
    };

    console.log(`Launching browser in ${isProduction ? 'production' : 'development'} mode`);
    console.log(`Using args: ${argsToUse.join(' ')}`);

    try {
      // First attempt with configured args
      return await puppeteer.launch(launchOptions);
    } catch (error) {
      console.warn('First browser launch attempt failed:', error.message);
      
      try {
        // Fallback attempt with minimal args
        console.log('Trying fallback launch with minimal args...');
        return await puppeteer.launch({
          headless: true,
          args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
        });
      } catch (fallbackError) {
        console.error('Fallback browser launch also failed:', fallbackError.message);
        
        // Last resort - try without any custom args
        console.log('Trying last resort launch without custom args...');
        try {
          return await puppeteer.launch({
            headless: true,
          });
        } catch (lastResortError) {
          console.error('All browser launch attempts failed');
          throw new Error(`Browser initialization failed: ${error.message}`);
        }
      }
    }
  }

  /**
   * Main method to scrape businesses based on search parameters
   * This method will coordinate the scraping process and return
   * normalized business data
   *
   * @param params - Search parameters including businessType and location
   * @returns Promise<BusinessResult[]> - Array of scraped business results
   */
  async scrapeBusinesses(params: ScrapeParams): Promise<BusinessResult[]> {
    // Log the scraping request for debugging
    console.log('Starting scrape with params:', params);

    const requestParams = {
      baseURL: 'https://www.google.com',
      query: `${params.businessType} in ${params.location}`,
      hl: 'en',
    };

    let browser: Browser;
    let page: Page;

    try {
      // Launch browser with fallback strategy for different environments
      browser = await this.launchBrowserWithFallback();

      page = await browser.newPage();

      // Set user agent to avoid bot detection
      await page.setUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
      );
    } catch (error) {
      console.error('Failed to launch browser:', error);

      // Provide helpful error messages based on the error type
      if (
        error.message.includes('libnspr4.so') ||
        error.message.includes('shared libraries')
      ) {
        throw new Error(
          'Chrome dependencies missing. Please run: sudo apt install -y libnspr4 libnss3 libatk-bridge2.0-0 libdrm2 libgtk-3-0 libgbm1 libasound2',
        );
      } else if (error.message.includes('Failed to launch')) {
        throw new Error(
          'Browser launch failed. This might be due to missing Chrome/Chromium or insufficient permissions. Consider using Docker or installing Chrome dependencies.',
        );
      } else {
        throw new Error(`Browser initialization failed: ${error.message}`);
      }
    }

    const URL = `${requestParams.baseURL}/maps/search/${encodeURIComponent(requestParams.query)}?hl=${requestParams.hl}`;

    try {
      // Configure page settings
      page.setDefaultNavigationTimeout(60000);
      await page.setViewport({ width: 1366, height: 768 });

      // Navigate to Google Maps
      console.log('Navigating to:', URL);
      await page.goto(URL, { waitUntil: 'networkidle2' });

      // Wait for the page to load completely
      try {
        await page.waitForSelector('.m6QErb[aria-label]', { timeout: 10000 });
      } catch (selectorError) {
        console.warn(
          'Could not find search results container, trying alternative approach',
        );
        // Try to wait for any results container
        await page
          .waitForSelector('[data-result-index]', { timeout: 5000 })
          .catch(() => {
            console.warn('No results found on the page');
          });
      }

      const scrollContainer = '.m6QErb[aria-label]';
      const localPlacesInfo: BusinessResult[] = [];

      // Give the page time to load
      await new Promise((resolve) => setTimeout(resolve, 3000));

      // Scroll and collect data
      try {
        await this.scrollPage(page, scrollContainer);
        const pageData = await this.fillDataFromPage(page);
        localPlacesInfo.push(...pageData);
        console.log('page:', pageData);

        console.log(
          `Scraping completed. Found ${localPlacesInfo.length} businesses`,
        );

        // If no results, provide helpful feedback
        if (localPlacesInfo.length === 0) {
          console.warn('No businesses found. This might be due to:');
          console.warn('1. Changed Google Maps HTML structure');
          console.warn('2. Anti-bot detection');
          console.warn('3. No results for the search query');
          console.warn('4. Network or loading issues');
          return localPlacesInfo;
        }

        // Save scraped businesses to database with duplicate handling
        console.log('Saving businesses to database...');
        await this.saveBatchToDatabase(localPlacesInfo, {
          businessType: params.businessType,
          location: params.location,
        });

      } catch (scrapeError) {
        console.error('Error during scraping process:', scrapeError);
        // Don't throw here, return empty array with warning
        console.warn('Scraping failed, returning empty results');
      }

      return localPlacesInfo;
    } catch (navigationError) {
      console.error('Navigation or page interaction error:', navigationError);
      throw new Error(
        `Failed to load or interact with Google Maps: ${navigationError.message}`,
      );
    } finally {
      // Always close the browser to free resources
      try {
        await browser.close();
        console.log('Browser closed successfully');
      } catch (closeError) {
        console.warn('Warning: Could not close browser properly:', closeError);
      }
    }
  }

  async scrollPage(page: Page, scrollContainer: string) {
    let lastHeight = await page.evaluate(
      `document.querySelector('${scrollContainer}').scrollHeight`,
    );
    while (true) {
      await page.evaluate(
        `document.querySelector('${scrollContainer}').scrollTo(0, document.querySelector('${scrollContainer}').scrollHeight)`,
      );
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const newHeight = await page.evaluate(
        `document.querySelector('${scrollContainer}').scrollHeight`,
      );
      if (newHeight === lastHeight) {
        break;
      }
      lastHeight = newHeight;
    }
  }

  async fillDataFromPage(page: Page): Promise<BusinessResult[]> {
    const dataFromPage = await page.evaluate(() => {
      // Helper function to extract phone numbers from text using regex
      const extractPhoneFromText = (text: string): string | null => {
        if (!text) return null;

        // Common phone number patterns
        const phonePatterns = [
          /\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g, // (123) 456-7890 or 123-456-7890
          /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/g, // 123.456.7890
          /\+?1?[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g, // +1-123-456-7890
        ];

        for (const pattern of phonePatterns) {
          const match = text.match(pattern);
          if (match) {
            return match[0].trim();
          }
        }
        return null;
      };

      return Array.from(document.querySelectorAll('.bfdHYd')).map(
        (el, index) => {
          // Safe null check for parent element
          const parent = el.parentElement;
          const placeUrl =
            parent?.querySelector('.hfpxzc')?.getAttribute('href') || '';

          const urlPattern =
            /!1s(?<id>[^!]+).+!3d(?<latitude>[^!]+)!4d(?<longitude>[^!]+)/gm;
          const matches = placeUrl ? [...placeUrl.matchAll(urlPattern)] : [];
          const dataId = matches[0]?.groups?.id || '';
          const latitude = matches[0]?.groups?.latitude || '';
          const longitude = matches[0]?.groups?.longitude || '';

          // Extract all the data with safe null checks
          const title =
            el.querySelector('.qBF1Pd')?.textContent?.trim() ||
            'Unknown Business';
          const address =
            el
              .querySelector(
                '.W4Efsd:last-child > .W4Efsd:nth-of-type(1) > span:last-child',
              )
              ?.textContent?.replaceAll('·', '')
              .trim() || 'Unknown Address';
          const businessType =
            el
              .querySelector(
                '.W4Efsd:last-child > .W4Efsd:nth-of-type(1) > span:first-child',
              )
              ?.textContent?.replaceAll('·', '')
              .trim() || 'Unknown Type';

          // Try multiple phone number selectors
          let phone: string | null = null;
          const phoneSelectors = [
            // Original selector
            '.W4Efsd:last-child > .W4Efsd:nth-of-type(3) > span:last-child',
            // Alternative selectors
            '.W4Efsd:last-child > .W4Efsd:nth-of-type(3) > span:first-child',
            '.W4Efsd span[aria-label*="phone"]',
            '.W4Efsd span[data-value*="phone"]',
            '[data-item-id] span',
            // More generic selectors
            '.W4Efsd span',
            '.fontBodyMedium span',
          ];

          // Try each selector
          for (const selector of phoneSelectors) {
            try {
              const phoneElement = el.querySelector(selector);
              if (phoneElement) {
                const phoneText = phoneElement.textContent?.trim();
                if (phoneText) {
                  // Check if it looks like a phone number
                  const extractedPhone = extractPhoneFromText(phoneText);
                  if (extractedPhone) {
                    phone = extractedPhone;
                    break;
                  }
                }
              }
            } catch (e) {
              // Continue to next selector if this one fails
            }
          }

          // If no phone found with selectors, search all text content
          if (!phone) {
            const allText = el.textContent || '';
            phone = extractPhoneFromText(allText);
          }

          // Debug logging for first few items
          if (index < 3) {
            console.log(`Debug item ${index + 1}:`, {
              title,
              phone,
              address,
              allSelectors: phoneSelectors.map((sel) => ({
                selector: sel,
                found: !!el.querySelector(sel),
                text: el.querySelector(sel)?.textContent?.trim(),
              })),
            });
          }

          return {
            title,
            rating: el.querySelector('.MW4etd')?.textContent?.trim(),
            reviews: el
              .querySelector('.UY7F9')
              ?.textContent?.replace('(', '')
              .replace(')', '')
              .trim(),
            type: businessType,
            address,
            openState: el
              .querySelector(
                '.W4Efsd:last-child > .W4Efsd:nth-of-type(3) > span:first-child',
              )
              ?.textContent?.replaceAll('·', '')
              .trim(),
            phone: phone,
            website: el.querySelector('a[data-value]')?.getAttribute('href'),
            description: el
              .querySelector('.W4Efsd:last-child > .W4Efsd:nth-of-type(2)')
              ?.textContent?.replace('·', '')
              .trim(),
            serviceOptions: el
              .querySelector('.qty3Ue')
              ?.textContent?.replaceAll('·', '')
              .replaceAll('  ', ' ')
              .trim(),
            gpsCoordinates: { latitude, longitude },
            placeUrl,
            dataId,
            // Add debug info
            debugInfo:
              index < 5
                ? {
                    innerHTML: el.innerHTML.substring(0, 500) + '...',
                    allText: el.textContent?.substring(0, 200) + '...',
                  }
                : undefined,
          };
        },
      );
    });

    // Map the scraped data to BusinessResult format to match our interface
    return dataFromPage.map(
      (item: any): BusinessResult => ({
        id: item.dataId,
        name: item.title,
        type: item.type,
        location: item.address,
        phone: item.phone,
        website: item.website,
        rating: item.rating ? parseFloat(item.rating) : undefined,
        hours: item.openState,
        description: item.description,
      }),
    );
  }

  /**
   * Converts BusinessResult array to ScrapedBusinessData array for database saving
   */
  private convertToScrapedData(
    businesses: BusinessResult[],
    searchParams: { businessType?: string; location?: string }
  ): ScrapedBusinessData[] {
    return businesses.map((business) => ({
      name: business.name,
      type: business.type,
      location: business.location,
      phone: business.phone,
      website: business.website,
      rating: business.rating,
      hours: business.hours,
      description: business.description,
      id: business.id, // This is the Google Place ID
      latitude: undefined, // Would need to extract from GPS coordinates if available
      longitude: undefined,
      sourceQuery: searchParams.businessType && searchParams.location 
        ? `${searchParams.businessType} in ${searchParams.location}`
        : undefined,
    }));
  }

  /**
   * Saves a batch of scraped businesses to the database
   * Handles duplicates automatically using the BusinessService
   */
  private async saveBatchToDatabase(
    businesses: BusinessResult[],
    searchParams: { businessType?: string; location?: string },
    options: {
      updateExisting?: boolean;
    } = {}
  ): Promise<{
    saved: number;
    created: number;
    updated: number;
    skipped: number;
  }> {
    try {
      // Convert to the format expected by BusinessService
      const scrapedData = this.convertToScrapedData(businesses, searchParams);

      // Save to database with duplicate handling
      const result = await this.businessService.saveBatchBusinesses(scrapedData, {
        updateExisting: options.updateExisting !== false, // Default to true
        sourceQuery: searchParams.businessType && searchParams.location 
          ? `${searchParams.businessType} in ${searchParams.location}`
          : undefined,
      });

      console.log(`📊 Database save results:`);
      console.log(`   ✅ Created: ${result.created} new businesses`);
      console.log(`   🔄 Updated: ${result.updated} existing businesses`);
      console.log(`   ⏭️  Skipped: ${result.skipped} duplicates`);
      console.log(`   💾 Total saved: ${result.saved.length}`);

      return {
        saved: result.saved.length,
        created: result.created,
        updated: result.updated,
        skipped: result.skipped,
      };

    } catch (error) {
      console.error('Error saving businesses to database:', error);
      // Don't throw - let the scraping continue even if database save fails
      return {
        saved: 0,
        created: 0,
        updated: 0,
        skipped: 0,
      };
    }
  }

}
