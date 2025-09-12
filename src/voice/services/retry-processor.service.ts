import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Inject, forwardRef } from '@nestjs/common';
import { RetryService } from './retry.service';
import { CallStatusService } from './call-status.service';

@Injectable()
export class RetryProcessorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RetryProcessorService.name);
  private processingInterval: NodeJS.Timeout | null = null;
  private readonly PROCESSING_INTERVAL_MS = 60 * 1000; // Process every 1 minute
  private isProcessing = false;

  constructor(
    private readonly retryService: RetryService,
    @Inject(forwardRef(() => CallStatusService))
    private readonly callStatusService: CallStatusService,
  ) {}

  /**
   * Start the retry processor when the module initializes
   */
  onModuleInit() {
    this.logger.log('Starting retry processor...');
    this.startProcessor();
  }

  /**
   * Stop the retry processor when the module is destroyed
   */
  onModuleDestroy() {
    this.logger.log('Stopping retry processor...');
    this.stopProcessor();
  }

  /**
   * Start the background retry processor
   */
  private startProcessor(): void {
    if (this.processingInterval) {
      this.logger.warn('Retry processor is already running');
      return;
    }

    this.processingInterval = setInterval(async () => {
      if (this.isProcessing) {
        this.logger.debug('Retry processor is already processing, skipping this cycle');
        return;
      }

      try {
        this.isProcessing = true;
        await this.processRetries();
      } catch (error) {
        this.logger.error('Error in retry processing cycle:', error);
      } finally {
        this.isProcessing = false;
      }
    }, this.PROCESSING_INTERVAL_MS);

    this.logger.log(`Retry processor started with ${this.PROCESSING_INTERVAL_MS / 1000}s interval`);
  }

  /**
   * Stop the background retry processor
   */
  private stopProcessor(): void {
    if (this.processingInterval) {
      clearInterval(this.processingInterval);
      this.processingInterval = null;
      this.logger.log('Retry processor stopped');
    }
  }

  /**
   * Main processing loop
   */
  private async processRetries(): Promise<void> {
    const startTime = Date.now();

    try {
      // Process all due retries
      const processedCount = await this.retryService.processDueRetries();

      const duration = Date.now() - startTime;
      if (processedCount > 0) {
        this.logger.log(`Retry processing completed: ${processedCount} calls processed in ${duration}ms`);
      } else {
        this.logger.debug(`Retry processing completed: no calls due for retry (${duration}ms)`);
      }

      // Optional: Clean up old retry records (calls older than 7 days)
      await this.cleanupOldRetryRecords();

    } catch (error) {
      this.logger.error('Error during retry processing:', error);
    }
  }

  /**
   * Clean up old retry records to prevent database bloat
   */
  private async cleanupOldRetryRecords(): Promise<void> {
    // This is optional and can be run less frequently
    // For now, we'll skip this to keep it simple
    // In the future, we could add a weekly cleanup job
  }

  /**
   * Manual trigger for processing retries (useful for testing)
   */
  async triggerRetryProcessing(): Promise<number> {
    if (this.isProcessing) {
      throw new Error('Retry processing is already in progress');
    }

    this.logger.log('Manually triggering retry processing...');
    
    try {
      this.isProcessing = true;
      const processedCount = await this.retryService.processDueRetries();
      this.logger.log(`Manual retry processing completed: ${processedCount} calls processed`);
      return processedCount;
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Get processor status
   */
  getProcessorStatus(): {
    isRunning: boolean;
    isProcessing: boolean;
    intervalMs: number;
  } {
    return {
      isRunning: this.processingInterval !== null,
      isProcessing: this.isProcessing,
      intervalMs: this.PROCESSING_INTERVAL_MS,
    };
  }

  /**
   * Pause the processor (for maintenance)
   */
  pauseProcessor(): void {
    if (this.processingInterval) {
      this.stopProcessor();
      this.logger.log('Retry processor paused');
    }
  }

  /**
   * Resume the processor
   */
  resumeProcessor(): void {
    if (!this.processingInterval) {
      this.startProcessor();
      this.logger.log('Retry processor resumed');
    }
  }
}