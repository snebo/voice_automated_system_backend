import { Module } from '@nestjs/common';
import { ScraperController } from './scraper.controller';
import { ScraperService } from './scraper.service';
import { BusinessService } from './business.service';
import { PrismaService } from '../common/prisma.service';

/**
 * ScraperModule is a NestJS module that encapsulates all scraping-related functionality.
 * This module groups together the controller and service for business scraping operations.
 * 
 * The module follows NestJS's modular architecture pattern, making it easy to:
 * - Import into other modules when scraping functionality is needed
 * - Maintain and test scraping features in isolation
 * - Scale and extend with additional providers and controllers
 */
@Module({
  // Controllers array defines which controllers belong to this module
  // These controllers handle incoming HTTP requests
  controllers: [ScraperController],
  
  // Providers array defines the services and other providers that belong to this module
  // These are instantiated by the NestJS injector and can be shared across the module
  providers: [
    ScraperService,
    BusinessService, // Handles database operations and duplicate detection
    PrismaService,   // Provides database access
  ],
  
  // Exports array defines which providers should be available to other modules
  // that import this module. This allows other modules to use these services
  exports: [
    ScraperService,
    BusinessService,
    PrismaService,
  ],
  
  // Imports array would include other modules that this module depends on
  imports: [
    // Future imports might include:
    // HttpModule,           // For making HTTP requests to external APIs
    // CacheModule,          // For caching scraped results
    // ConfigModule,         // For configuration management
  ],
})
export class ScraperModule {
  /**
   * Constructor for the ScraperModule
   * Can be used for module initialization logic if needed
   */
  constructor() {
    console.log('ScraperModule has been initialized with database integration');
  }

  /**
   * Optional: Configure method can be used for dynamic module configuration
   * This would allow the module to be configured with different options
   * when imported into other modules
   * 
   * Example usage:
   * ScraperModule.forRoot({ apiKey: 'xxx', rateLimit: 100 })
   */
  // static forRoot(options: ScraperModuleOptions): DynamicModule {
  //   return {
  //     module: ScraperModule,
  //     providers: [
  //       {
  //         provide: 'SCRAPER_OPTIONS',
  //         useValue: options,
  //       },
  //       ScraperService,
  //     ],
  //     controllers: [ScraperController],
  //     exports: [ScraperService],
  //   };
  // }
}