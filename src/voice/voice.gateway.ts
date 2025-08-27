import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { VoiceData } from 'src/common/interfaces';
import { Server } from 'ws';

// creating a websock for twilio to stream audio to
@WebSocketGateway({
  path: '/voice/stream', // websocket path
  transports: ['websocket'],
})
export class VoiceGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(VoiceGateway.name);
  private clientMetadata = new Map<WebSocket, { id: string }>();

  // when a client connects to the websocket
  handleConnection(client: WebSocket) {
    const mediaStreamConnectedAt = new Date().toISOString();
    this.logger.log(`Media stream connected at: ${mediaStreamConnectedAt}`);

    const id = Date.now().toString();
    this.clientMetadata.set(client, { id });
    this.logger.log(`Client connected: ${id}`);
  }

  handleDisconnect(client: WebSocket) {
    const meta = this.clientMetadata.get(client); // get client metadata
    this.logger.log(`Client disconnected: ${meta?.id}`);
    this.clientMetadata.delete(client); // remove client from metadata
  }

  @SubscribeMessage('media')
  handleMediaEvent(
    @MessageBody() data: VoiceData,
    @ConnectedSocket() client: WebSocket,
  ) {
    const meta = this.clientMetadata.get(client);

    // For now, echo silence back (20ms of PCM silence)
    // PCM 8000Hz, 16-bit, mono = 320 bytes for 20ms
    const silenceBuffer = Buffer.alloc(320);

    const mediaMessage = {
      event: 'media',
      streamSid: data.streamSid,
      media: {
        payload: silenceBuffer.toString('base64'),
      },
    };

    client.send(JSON.stringify(mediaMessage));

    this.logger.debug(`Echoed silence to client ${meta?.id}`);
  }

  @SubscribeMessage('start')
  handleStartEvent(
    @MessageBody() data: any,
    @ConnectedSocket() client: WebSocket,
  ) {
    const meta = this.clientMetadata.get(client);
    this.logger.log(`Stream started for client ${meta?.id}`);
    this.logger.debug(`Stream metadata: ${JSON.stringify(data)}`);
  }

  @SubscribeMessage('stop')
  handleStopEvent(@ConnectedSocket() client: WebSocket) {
    const meta = this.clientMetadata.get(client);
    this.logger.log(`Stream stopped for client ${meta?.id}`);
  }
}
