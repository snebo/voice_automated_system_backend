-- Delete all calls older than yesterday (keeps today's calls)
DELETE FROM "TranscriptTurn" 
WHERE "callId" IN (
    SELECT id FROM "Call" 
    WHERE "createdAt" < CURRENT_DATE
);

DELETE FROM "IvrStep" 
WHERE "callId" IN (
    SELECT id FROM "Call" 
    WHERE "createdAt" < CURRENT_DATE
);

DELETE FROM "CallStatusHistory" 
WHERE "callId" IN (
    SELECT id FROM "Call" 
    WHERE "createdAt" < CURRENT_DATE
);

DELETE FROM "Call" 
WHERE "createdAt" < CURRENT_DATE;

-- Or if you want to delete ALL calls:
-- DELETE FROM "TranscriptTurn";
-- DELETE FROM "IvrStep";
-- DELETE FROM "CallStatusHistory";
-- DELETE FROM "Call";