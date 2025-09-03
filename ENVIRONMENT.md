# Environment Variables Setup

## 🚀 Quick Start

### Local Development
1. Copy the environment template:
   ```bash
   cp .env.example .env.development.local
   ```
2. Edit `.env.development.local` with your actual values
3. Run with Docker Compose:
   ```bash
   docker-compose up --build
   ```

### Production Deployment (Render)
1. Set environment variables in Render's dashboard
2. Deploy using Docker or build commands
3. Render will automatically inject the secure values

## 📋 Required Environment Variables

### Core Application
| Variable | Description | Example |
|----------|-------------|---------|
| `PORT` | Server port | `3000` |
| `NODE_ENV` | Environment mode | `production` |
| `LOG_LEVEL` | Logging level | `info` |
| `HOST` | Server hostname | `your-app.onrender.com` |
| `PUBLIC_URL` | Public URL | `https://your-app.onrender.com` |

### Database
| Variable | Description | Example |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://user:pass@host:5432/db` |

### Twilio (Voice Service)
| Variable | Description | Where to Get |
|----------|-------------|--------------|
| `TWILIO_ACCOUNT_SID` | Twilio Account SID | [Twilio Console](https://console.twilio.com/) |
| `TWILIO_AUTH_TOKEN` | Twilio Auth Token | [Twilio Console](https://console.twilio.com/) |
| `TWILIO_PHONE_NUMBER` | Your Twilio phone number | [Twilio Phone Numbers](https://console.twilio.com/us1/develop/phone-numbers/manage/incoming) |

### OpenAI
| Variable | Description | Where to Get |
|----------|-------------|--------------|
| `OPENAI_API_KEY` | OpenAI API Key | [OpenAI API Keys](https://platform.openai.com/api-keys) |
| `OPENAI_REALTIME_MODEL` | Realtime model name | `gpt-4o-realtime-preview-2024-12-17` |

### Redis
| Variable | Description | Example |
|----------|-------------|---------|
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |

## 🔒 Security Best Practices

### ✅ DO
- Use your deployment platform's environment variable system
- Rotate API keys regularly
- Use different keys for development/staging/production
- Keep .env files in .gitignore

### ❌ DON'T
- Commit API keys to Git
- Share keys in chat/email
- Use production keys in development
- Hardcode keys in source code

## 🐳 Docker Deployment

### With Docker Compose (Recommended)
```bash
# Set environment variables on your host system
export OPENAI_API_KEY="your-key-here"
export DATABASE_URL="your-db-url-here"
# ... set other variables

# Run the application
docker-compose up --build
```

### With Docker Run
```bash
docker build -t voice-service-backend .

docker run -p 3000:3000 \
  -e OPENAI_API_KEY="your-key" \
  -e DATABASE_URL="your-db-url" \
  -e TWILIO_ACCOUNT_SID="your-sid" \
  -e TWILIO_AUTH_TOKEN="your-token" \
  -e TWILIO_PHONE_NUMBER="your-phone" \
  -e REDIS_URL="your-redis-url" \
  voice-service-backend
```

## 🚀 Render Deployment

### Step 1: Set Environment Variables in Render
1. Go to your Render service dashboard
2. Navigate to "Environment" tab
3. Add each environment variable:
   - `OPENAI_API_KEY`: `sk-proj-your-key...`
   - `DATABASE_URL`: `postgresql://user:pass@host/db`
   - `TWILIO_ACCOUNT_SID`: `AC123...`
   - `TWILIO_AUTH_TOKEN`: `your-token`
   - `TWILIO_PHONE_NUMBER`: `+1234567890`
   - `REDIS_URL`: `redis://user:pass@host:port`
   - `NODE_ENV`: `production`
   - `LOG_LEVEL`: `info`

### Step 2: Deploy
- Render will automatically use these variables when building and running your app
- No keys will appear in your code or logs
- Variables are encrypted and secure

## ❓ Troubleshooting

### Common Issues
1. **"Missing environment variable" error**: Ensure all required variables are set
2. **Database connection failed**: Check DATABASE_URL format and connectivity
3. **Twilio authentication failed**: Verify TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN
4. **OpenAI API error**: Check OPENAI_API_KEY is valid and has credits

### Debug Commands
```bash
# Check if environment variables are loaded
docker-compose exec backend env | grep -E "(OPENAI|TWILIO|DATABASE)"

# Test database connection
docker-compose exec backend npx prisma db pull

# View application logs
docker-compose logs backend
```

## 🔗 Useful Links
- [Render Environment Variables Guide](https://render.com/docs/environment-variables)
- [Docker Compose Environment Variables](https://docs.docker.com/compose/environment-variables/)
- [Twilio Console](https://console.twilio.com/)
- [OpenAI API Keys](https://platform.openai.com/api-keys)