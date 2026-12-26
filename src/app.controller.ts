import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service';
import { appMode } from './app-mode';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('healthz')
  getHealth() {
    return { ok: true, ts: new Date().toISOString(), mode: appMode() };
  }
}
