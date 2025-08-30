import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function cleanupOldCalls() {
  try {
    // Calculate yesterday's date at midnight
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(23, 59, 59, 999);
    
    console.log(`Deleting calls created before: ${yesterday.toISOString()}`);
    
    // First, get the IDs of calls to delete
    const callsToDelete = await prisma.call.findMany({
      where: {
        createdAt: {
          lt: yesterday
        }
      },
      select: { id: true }
    });
    
    const callIds = callsToDelete.map(call => call.id);
    console.log(`Found ${callIds.length} calls to delete`);
    
    if (callIds.length === 0) {
      console.log('No calls found to delete');
      return;
    }
    
    // Delete related records first (due to foreign key constraints)
    const transcriptResult = await prisma.transcriptTurn.deleteMany({
      where: {
        callId: {
          in: callIds
        }
      }
    });
    console.log(`Deleted ${transcriptResult.count} transcript turns`);
    
    const ivrResult = await prisma.ivrStep.deleteMany({
      where: {
        callId: {
          in: callIds
        }
      }
    });
    console.log(`Deleted ${ivrResult.count} IVR steps`);
    
    const statusResult = await prisma.callStatusHistory.deleteMany({
      where: {
        callId: {
          in: callIds
        }
      }
    });
    console.log(`Deleted ${statusResult.count} status history entries`);
    
    // Finally delete the calls
    const callResult = await prisma.call.deleteMany({
      where: {
        id: {
          in: callIds
        }
      }
    });
    console.log(`Deleted ${callResult.count} calls`);
    
    console.log('Cleanup completed successfully!');
  } catch (error) {
    console.error('Error during cleanup:', error);
  } finally {
    await prisma.$disconnect();
  }
}

// For deleting ALL calls (use with caution!)
async function deleteAllCalls() {
  try {
    console.log('Deleting ALL calls and related data...');
    
    await prisma.transcriptTurn.deleteMany({});
    console.log('Deleted all transcript turns');
    
    await prisma.ivrStep.deleteMany({});
    console.log('Deleted all IVR steps');
    
    await prisma.callStatusHistory.deleteMany({});
    console.log('Deleted all status history');
    
    const result = await prisma.call.deleteMany({});
    console.log(`Deleted ${result.count} calls`);
    
    console.log('All calls deleted successfully!');
  } catch (error) {
    console.error('Error during cleanup:', error);
  } finally {
    await prisma.$disconnect();
  }
}

// Parse command line arguments
const args = process.argv.slice(2);

if (args[0] === '--all') {
  console.log('WARNING: This will delete ALL calls from the database!');
  console.log('Press Ctrl+C to cancel, or wait 5 seconds to continue...');
  setTimeout(() => {
    deleteAllCalls();
  }, 5000);
} else {
  cleanupOldCalls();
}