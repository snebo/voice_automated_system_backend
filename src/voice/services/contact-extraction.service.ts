import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TranscriptService } from './transcript.service';
import { ColdStartService } from '../cold-start.service';

interface ExtractedContact {
  name?: string;
  title?: string;
  department?: string;
  email?: string;
  phone?: string;
  extension?: string;
  notes?: string;
}

interface ContactExtractionResult {
  contacts: ExtractedContact[];
  extractionSuccess: boolean;
  extractionError?: string;
  rawResponse?: string;
}

@Injectable()
export class ContactExtractionService {
  private readonly logger = new Logger(ContactExtractionService.name);
  private readonly openaiApiKey: string;
  private readonly openaiApiUrl = 'https://api.openai.com/v1/chat/completions';

  constructor(
    private readonly configService: ConfigService,
    private readonly transcriptService: TranscriptService,
    private readonly coldStartService: ColdStartService,
  ) {
    this.openaiApiKey = this.configService.get<string>('OPENAI_API_KEY') || '';
    if (!this.openaiApiKey) {
      this.logger.error('OPENAI_API_KEY not found in environment variables');
    }
  }

  /**
   * Extract contact information from a completed call's transcript
   */
  async extractContactsFromCall(
    callId: string,
  ): Promise<ContactExtractionResult> {
    try {
      // Get the full call transcript
      const transcriptData =
        await this.transcriptService.getCallTranscript(callId);

      if (transcriptData.transcriptTurns.length === 0) {
        return {
          contacts: [],
          extractionSuccess: false,
          extractionError: 'No transcript turns found for call',
        };
      }

      // Format transcript for AI processing
      const formattedTranscript = this.formatTranscriptForExtraction(
        transcriptData.transcriptTurns,
      );

      // Call OpenAI to extract contacts
      const extractionResult =
        await this.callOpenAIForExtraction(formattedTranscript);

      this.logger.log(
        `Extracted ${extractionResult.contacts.length} contacts for call ${callId}`,
      );

      return extractionResult;
    } catch (error) {
      this.logger.error(
        `Failed to extract contacts for call ${callId}:`,
        error,
      );
      return {
        contacts: [],
        extractionSuccess: false,
        extractionError: error.message,
      };
    }
  }

  /**
   * Save extracted contacts to the call record
   */
  async saveContactsToCall(
    callId: string,
    extractionResult: ContactExtractionResult,
  ): Promise<void> {
    try {
      const prisma = this.coldStartService.getPrismaClient();

      const contactsData = {
        extractedAt: new Date().toISOString(),
        extractionSuccess: extractionResult.extractionSuccess,
        contacts: extractionResult.contacts.map((contact) => ({
          name: contact.name || null,
          title: contact.title || null,
          department: contact.department || null,
          email: contact.email || null,
          phone: contact.phone || null,
          extension: contact.extension || null,
          notes: contact.notes || null,
        })),
        extractionError: extractionResult.extractionError || null,
        totalContacts: extractionResult.contacts.length,
      };

      await prisma.call.update({
        where: { id: callId },
        data: {
          contacts: contactsData as any,
        },
      });

      this.logger.log(
        `Saved ${extractionResult.contacts.length} contacts for call ${callId}`,
      );
    } catch (error) {
      this.logger.error(`Failed to save contacts for call ${callId}:`, error);
      throw error;
    }
  }

  /**
   * Process call for contact extraction and save results
   */
  async processCallForContacts(
    callId: string,
  ): Promise<ContactExtractionResult> {
    const extractionResult = await this.extractContactsFromCall(callId);
    await this.saveContactsToCall(callId, extractionResult);
    return extractionResult;
  }

  /**
   * Format transcript turns into readable text for AI processing
   */
  private formatTranscriptForExtraction(transcriptTurns: any[]): string {
    return transcriptTurns
      .map((turn) => {
        const role = this.getRoleLabel(turn.role);
        return `[${role}]: ${turn.text}`;
      })
      .join('\n');
  }

  /**
   * Get human-readable role label
   */
  private getRoleLabel(role: string): string {
    switch (role) {
      case 'HUMAN':
        return 'HUMAN';
      case 'ASSISTANT':
        return 'AI';
      case 'IVR':
        return 'IVR';
      case 'SYSTEM':
        return 'SYSTEM';
      default:
        return 'UNKNOWN';
    }
  }

  /**
   * Call OpenAI GPT-3.5-turbo to extract contact information
   */
  private async callOpenAIForExtraction(
    transcript: string,
  ): Promise<ContactExtractionResult> {
    const extractionPrompt = `You are a professional contact information extraction assistant. Analyze this phone call transcript and extract any contact information that was shared for potential follow-up or transfer purposes.

TRANSCRIPT:
${transcript}

EXTRACTION TASK:
Extract contact information for people who were mentioned as:
- Contact persons for departments/services
- People to be transferred to or follow up with  
- Names, titles, emails, extensions, phone numbers shared
- Exclude casual mentions or names without contact context
- DO NOT extract the calling agent "Stephanie" or anyone from "Adorable Medical Staffing" as they are the callers, not contacts

Return ONLY valid JSON in this exact format:
{
  "contacts": [
    {
      "name": "Full Name",
      "title": "Job Title", 
      "department": "Department/Division",
      "email": "email@domain.com",
      "phone": "phone number",
      "extension": "ext number",
      "notes": "any additional context"
    }
  ]
}

Rules:
- Only include contacts that have actionable information (name + at least one contact method)
- Skip names mentioned casually without contact details
- If no contacts found, return: {"contacts": []}
- Include partial information if useful (name + department even without email/phone)
- Extract exactly as mentioned, don't infer or add information
- NEVER include the AI agent "Stephanie" from "Adorable Medical Staffing" as a contact
- NEVER include anyone identified as the caller or calling agent`;

    try {
      const response = await fetch(this.openaiApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.openaiApiKey}`,
        },
        body: JSON.stringify({
          model: 'gpt-3.5-turbo',
          messages: [
            {
              role: 'user',
              content: extractionPrompt,
            },
          ],
          temperature: 0.1, // Low temperature for consistent extraction
          max_tokens: 1000,
        }),
      });

      if (!response.ok) {
        throw new Error(
          `OpenAI API error: ${response.status} ${response.statusText}`,
        );
      }

      const apiResponse = await response.json();
      const extractedContent = apiResponse.choices[0]?.message?.content;

      if (!extractedContent) {
        throw new Error('No content returned from OpenAI API');
      }

      // Parse the JSON response
      let parsedResult;
      try {
        parsedResult = JSON.parse(extractedContent);
      } catch (parseError) {
        this.logger.warn(
          `Failed to parse OpenAI JSON response: ${extractedContent}`,
        );
        throw new Error(`Invalid JSON from OpenAI: ${parseError.message}`);
      }

      // Validate the response structure
      if (!parsedResult.contacts || !Array.isArray(parsedResult.contacts)) {
        throw new Error('OpenAI response missing contacts array');
      }

      return {
        contacts: parsedResult.contacts,
        extractionSuccess: true,
        rawResponse: extractedContent,
      };
    } catch (error) {
      this.logger.error('OpenAI contact extraction failed:', error);
      return {
        contacts: [],
        extractionSuccess: false,
        extractionError: error.message,
        rawResponse: error.message,
      };
    }
  }
}
