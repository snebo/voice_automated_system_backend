# Use Debian-based Node so apt-get is available
FROM node:20-bookworm-slim

# Install the OS libraries your app needs (the list you provided)
RUN apt-get update && apt-get install -y \
    ca-certificates \
    fonts-liberation \
    libappindicator3-1 \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libgbm1 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libxcomposite1 \
    libxdamage1 \
    libxrandr2 \
    libxss1 \
    libxtst6 \
    xdg-utils \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 1) Install Node deps
COPY package*.json ./

# 2) Copy Prisma schema (needed for postinstall script)
COPY prisma ./prisma

# 3) Install dependencies (postinstall will run prisma generate)
RUN npm ci

# 4) Copy source and build
COPY . .

RUN npm run build

# Set prod mode & expose port
ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# Run migrations with timeout then start the app
CMD ["sh", "-c", "echo 'Starting migration...' && timeout 300 npm run migrate:prod && echo 'Migration complete, starting app...' && npm run start:prod"]
