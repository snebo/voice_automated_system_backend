# Voice Service Backend

**Live demo:** https://voice-automated-system-frontend.vercel.app  
**API:** https://voice-automated-system-backend-1.onrender.com/demo/businesses

The API runs on a free server, so the first request can take about a minute.

A sophisticated AI-powered voice automation system that makes outbound calls via Twilio, integrates with OpenAI's real-time API for conversational AI, and includes advanced IVR navigation capabilities.

## Demo mode

The server starts in demo mode unless `APP_MODE=live`. Demo mode plays scripted
calls to made-up businesses through the same menu logic that live calls use, so
you can watch it choose a key, reach a person and collect their contact details.
It places no calls, uses no AI service and needs no database, Redis or keys.

```bash
npm install
npm run build
npm run start:demo
```

| Route | What it does |
| --- | --- |
| `GET /demo/businesses` | Sample businesses and the goals each one supports |
| `POST /demo/calls` | `{ "businessId", "goal" }`, returns a `callId` |
| `GET /demo/calls/:callId` | Everything that has happened on the call so far |

The contact details at the end of a demo call are part of the script. Live mode
extracts them from the transcript with OpenAI.

## Live mode and access control

- Call and scraper routes need an `x-api-key` header matching `API_ACCESS_KEY`,
  and stay closed if it is not set.
- `/voice/answer` and `/voice/status` accept only requests signed by Twilio, so
  `PUBLIC_URL` must be exactly the address Twilio calls.
- The audio WebSocket accepts only streams carrying a token for that call.

> Live calls are currently not expected to work: this code uses OpenAI's beta
> Realtime API and the `gpt-4o-realtime-preview` models, which OpenAI retired
> in May 2026. Moving to the current API is still to be done.

## 🚀 Features

- **Intelligent Outbound Calling**: Automated voice calls with goal-oriented conversation management
- **Real-time AI Conversations**: Integration with OpenAI's Realtime API for natural voice interactions
- **Advanced IVR Navigation**: AI-powered menu system navigation with DTMF and speech recognition
- **Voice Activity Detection (VAD)**: Sophisticated speech detection with barge-in capabilities
- **Contact Extraction**: Automatic extraction and storage of contact information from conversations
- **Call Management**: Complete call lifecycle tracking with status monitoring
- **Business Scraping**: Automated lead generation through web scraping
- **Real-time Transcription**: Live speech-to-text with proper speaker labeling and ordering

## 🛠 Technology Stack

- **Framework**: NestJS 11.x with TypeScript
- **Database**: PostgreSQL with Prisma ORM
- **Cache & Queue**: Redis for real-time state management
- **Voice Services**: Twilio Voice API with WebSocket streaming
- **AI Integration**: OpenAI Realtime API (gpt-4o-realtime)
- **Audio Processing**: μ-law audio format (g711_ulaw) at 8kHz
- **Web Scraping**: Puppeteer with stealth plugins
- **Containerization**: Docker support with multi-stage builds

## 📡 API Endpoints

### Call Management
- `POST /calls/start` - Initiate outbound calls with optional goals
- `GET /calls` - List calls with status filtering and pagination
- `GET /calls/:callId/status` - Get current call status
- `GET /calls/:callId/history` - Get call status history
- `GET /calls/:callId/contacts` - Get extracted contact information

### Transcripts & Analytics
- `GET /calls/:callId/transcript` - Get raw call transcript
- `GET /calls/:callId/transcript/formatted` - Get formatted transcript
- `GET /calls/:callId/stats` - Get call statistics and metrics

### Webhooks (Twilio Integration)
- `POST /voice/answer` - Handle call answer webhook
- `POST /voice/status` - Handle call status updates
- `WebSocket /voice/stream` - Real-time audio streaming endpoint

### Health
- `GET /healthz` - Health check endpoint

## ⚙️ Setup & Installation

### Prerequisites
- Node.js 18+ and npm
- PostgreSQL database
- Redis server
- Twilio account with Voice API access
- OpenAI API account with Realtime API access

### Environment Configuration

Create your environment file:
```bash
cp .env.example .env.development.local
```

Configure the following environment variables:
```bash
# Application
PORT=3000
NODE_ENV=development
LOG_LEVEL=info
PUBLIC_URL=https://your-domain.com

# Database
DATABASE_URL=postgresql://user:password@localhost:5432/voice_service

# Redis
REDIS_URL=redis://localhost:6379

# Twilio (get from Twilio Console)
TWILIO_ACCOUNT_SID=your_account_sid
TWILIO_AUTH_TOKEN=your_auth_token
TWILIO_PHONE_NUMBER=+1234567890

# OpenAI
OPENAI_API_KEY=your_api_key
OPENAI_REALTIME_MODEL=gpt-4o-realtime-preview-2024-12-17
```

### Installation

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Setup database:**
   ```bash
   # Generate Prisma client
   npm run db:generate
   
   # Run database migrations
   npm run db:migrate
   ```

3. **Start the development server:**
   ```bash
   npm run start:dev
   ```

## 🐳 Docker Deployment

### Using Docker Compose (Recommended)
```bash
# Set environment variables in your shell
export OPENAI_API_KEY="your-key-here"
export DATABASE_URL="your-db-url"
export TWILIO_ACCOUNT_SID="your-sid"
export TWILIO_AUTH_TOKEN="your-token"
# ... set other variables

# Run the application
docker-compose up --build
```

### Using Docker Build
```bash
# Build the image
docker build -t voice-service-backend .

# Run the container
docker run -p 3000:3000 \
  -e OPENAI_API_KEY="your-key" \
  -e DATABASE_URL="your-db-url" \
  -e TWILIO_ACCOUNT_SID="your-sid" \
  -e TWILIO_AUTH_TOKEN="your-token" \
  -e TWILIO_PHONE_NUMBER="your-phone" \
  -e REDIS_URL="your-redis-url" \
  voice-service-backend
```

## 🏗 Architecture Overview

### Core Components

#### Voice System (`/src/voice/`)
- **VoiceController**: REST API endpoints for call management
- **VoiceGateway**: WebSocket handler for Twilio media streams
- **RealtimeClientService**: OpenAI integration with turn-based response management
- **VadService**: Voice Activity Detection with barge-in capabilities
- **TtsPlayerService**: Text-to-speech audio streaming with backpressure control

#### IVR Engine (`/src/conv-engine/`)
- State machine for IVR interaction management
- Pattern matching for menu detection
- Human greeting recognition
- DTMF and speech response handling

#### Services (`/src/voice/services/`)
- **TranscriptService**: Call transcription with proper ordering
- **CallStatusService**: Call lifecycle management
- **ContactExtractionService**: AI-powered contact information extraction
- **IvrOrchestratorService**: IVR flow orchestration

#### Business Intelligence (`/src/scraper/`)
- Google Maps business scraping
- Lead generation and data normalization
- Duplicate detection and management

### Database Schema
- **Call**: Main call records with status tracking
- **TranscriptTurn**: Speaker-labeled conversation history
- **IvrStep**: IVR navigation history  
- **CallStatusHistory**: Status transition tracking
- **Business**: Scraped business information

## 🔄 Call Flow Process

1. **Call Initiation**: Create call record and place outbound call via Twilio
2. **Call Answer**: Establish WebSocket stream and initialize OpenAI session
3. **IVR Navigation**: Detect and navigate menu systems using AI decision-making
4. **Conversation**: Real-time bidirectional audio with conversation context
5. **Contact Extraction**: AI extracts contact details from conversation
6. **Call Completion**: Update status and store final transcript

## 🧪 Testing

```bash
# Run unit tests
npm run test

# Run e2e tests
npm run test:e2e

# Run tests with coverage
npm run test:cov

# Run linting
npm run lint

# Type checking
npm run build
```

## 📊 Monitoring & Logging

The system provides comprehensive logging at multiple levels:
- **Call Lifecycle**: Complete tracking from initiation to completion
- **Audio Pipeline**: TTS queue management and audio streaming metrics  
- **IVR Navigation**: Step-by-step menu navigation logging
- **AI Interactions**: Request/response cycles with turn management
- **Error Handling**: Detailed error logging with context

Log levels: `error`, `warn`, `info`, `debug`, `verbose`

## 🔒 Security Considerations

- Environment variables for all sensitive configuration
- No hardcoded credentials in source code
- Webhook signature validation for Twilio callbacks
- Rate limiting and input validation
- Secure WebSocket connections (WSS) in production

## 📚 Key Features Deep Dive

### Voice Activity Detection
- RMS energy-based speech detection
- Configurable thresholds for speech/silence
- Hysteresis to prevent false triggers
- Barge-in detection for natural interruptions

### IVR Navigation
- Pattern matching for menu options ("press 1 for...")
- AI decision-making for optimal path selection
- DTMF tone sending with stream restart handling
- Human detection to exit automated navigation

### Real-time Audio Processing
- Direct μ-law audio streaming (no transcoding)
- Backpressure management to prevent audio drops
- Queue-based audio playback with precise timing
- Turn-based response management to prevent overlaps

### Transcript Ordering
- Pre-allocated sequence numbers to prevent race conditions
- Turn boundary detection for proper chronological order
- Reserved transcript slots updated with actual content
- Fallback handling for edge cases

## 🤝 Contributing

1. Follow TypeScript best practices
2. Maintain test coverage for new features
3. Use descriptive commit messages
4. Ensure all builds pass before submitting PRs

## 📝 License

This project is licensed under the MIT License.