-- CreateEnum
CREATE TYPE "public"."CallStatus" AS ENUM ('QUEUED', 'IN_PROGRESS', 'HOLD', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "public"."SpeakerRole" AS ENUM ('HUMAN', 'ASSISTANT', 'IVR', 'SYSTEM');

-- CreateTable
CREATE TABLE "public"."Call" (
    "id" TEXT NOT NULL,
    "twilioCallSid" TEXT,
    "from" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "businessName" TEXT,
    "status" "public"."CallStatus" NOT NULL DEFAULT 'QUEUED',
    "goal" JSONB,
    "contacts" JSONB,
    "endedReason" TEXT,
    "answeredAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "duration" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Call_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."CallStatusHistory" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "status" "public"."CallStatus" NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CallStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."TranscriptTurn" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "role" "public"."SpeakerRole" NOT NULL,
    "text" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "meta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TranscriptTurn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."IvrStep" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "inputType" TEXT NOT NULL,
    "inputValue" TEXT,
    "promptText" TEXT,
    "matchedRule" TEXT,
    "decisionScore" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IvrStep_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."RetryConfig" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "intervalMinutes" INTEGER NOT NULL DEFAULT 15,
    "currentAttempt" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3),
    "stopConditions" JSONB NOT NULL DEFAULT '["COMPLETED", "MAX_ATTEMPTS"]',
    "originalCallData" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RetryConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."Business" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "normalizedName" TEXT NOT NULL,
    "type" TEXT,
    "address" TEXT,
    "normalizedAddress" TEXT,
    "city" TEXT,
    "state" TEXT,
    "phone" TEXT,
    "normalizedPhone" TEXT,
    "website" TEXT,
    "rating" DOUBLE PRECISION,
    "hours" TEXT,
    "description" TEXT,
    "googlePlaceId" TEXT,
    "latitude" TEXT,
    "longitude" TEXT,
    "sourceQuery" TEXT,
    "lastScrapedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "scrapedCount" INTEGER NOT NULL DEFAULT 1,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "called" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Business_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Call_twilioCallSid_key" ON "public"."Call"("twilioCallSid");

-- CreateIndex
CREATE INDEX "Call_status_idx" ON "public"."Call"("status");

-- CreateIndex
CREATE INDEX "Call_twilioCallSid_idx" ON "public"."Call"("twilioCallSid");

-- CreateIndex
CREATE INDEX "Call_createdAt_idx" ON "public"."Call"("createdAt");

-- CreateIndex
CREATE INDEX "CallStatusHistory_callId_createdAt_idx" ON "public"."CallStatusHistory"("callId", "createdAt");

-- CreateIndex
CREATE INDEX "TranscriptTurn_callId_seq_idx" ON "public"."TranscriptTurn"("callId", "seq");

-- CreateIndex
CREATE INDEX "IvrStep_callId_seq_idx" ON "public"."IvrStep"("callId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "RetryConfig_callId_key" ON "public"."RetryConfig"("callId");

-- CreateIndex
CREATE INDEX "RetryConfig_nextRetryAt_idx" ON "public"."RetryConfig"("nextRetryAt");

-- CreateIndex
CREATE INDEX "RetryConfig_enabled_nextRetryAt_idx" ON "public"."RetryConfig"("enabled", "nextRetryAt");

-- CreateIndex
CREATE INDEX "Business_normalizedName_idx" ON "public"."Business"("normalizedName");

-- CreateIndex
CREATE INDEX "Business_normalizedAddress_idx" ON "public"."Business"("normalizedAddress");

-- CreateIndex
CREATE INDEX "Business_city_state_idx" ON "public"."Business"("city", "state");

-- CreateIndex
CREATE INDEX "Business_type_idx" ON "public"."Business"("type");

-- CreateIndex
CREATE INDEX "Business_lastScrapedAt_idx" ON "public"."Business"("lastScrapedAt");

-- CreateIndex
CREATE INDEX "Business_googlePlaceId_idx" ON "public"."Business"("googlePlaceId");

-- CreateIndex
CREATE INDEX "Business_called_idx" ON "public"."Business"("called");

-- CreateIndex
CREATE UNIQUE INDEX "Business_normalizedName_normalizedAddress_key" ON "public"."Business"("normalizedName", "normalizedAddress");

-- CreateIndex
CREATE UNIQUE INDEX "Business_normalizedPhone_key" ON "public"."Business"("normalizedPhone");

-- AddForeignKey
ALTER TABLE "public"."CallStatusHistory" ADD CONSTRAINT "CallStatusHistory_callId_fkey" FOREIGN KEY ("callId") REFERENCES "public"."Call"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."TranscriptTurn" ADD CONSTRAINT "TranscriptTurn_callId_fkey" FOREIGN KEY ("callId") REFERENCES "public"."Call"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."IvrStep" ADD CONSTRAINT "IvrStep_callId_fkey" FOREIGN KEY ("callId") REFERENCES "public"."Call"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."RetryConfig" ADD CONSTRAINT "RetryConfig_callId_fkey" FOREIGN KEY ("callId") REFERENCES "public"."Call"("id") ON DELETE CASCADE ON UPDATE CASCADE;
