const axios = require("axios");
const fs = require("fs");
const path = require("path");

// Configuration
const API_BASE_URL =
  process.env.CASCADE_API_URL || "https://belmont.cascadecms.com/api/v1";
const USERNAME = process.env.CASCADE_USER;
const PASSWORD = process.env.CASCADE_PASSWORD;
const SITE_NAME = process.env.CASCADE_SITE_NAME || "WWW 2023";

const BATCH_SIZE = 5;
const DELAY_BETWEEN_BATCHES = 2000; // ms
const DRY_RUN = process.env.DRY_RUN === "true";
const DEBUG = process.env.DEBUG === "true";
const FORCE_UPDATE = process.env.FORCE_UPDATE === "true";
const MAX_PROFILES = process.env.MAX_PROFILES
  ? parseInt(process.env.MAX_PROFILES)
  : undefined;

const OUTPUT_LOG = path.resolve(
  __dirname,
  "data",
  "profile_updates_success.json",
);
const ERROR_LOG = path.resolve(
  __dirname,
  "data",
  "profile_updates_errors.json",
);

// Create axios instance with query parameters for auth
const apiClient = axios.create({
  timeout: 10000,
});

// Sleep utility
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Publish a page by ID
 * 
 * Cascade CMS publish endpoint is unique:
 * - Endpoint: /api/v1/publish/{identifier}
 * - Method: POST
 * - Body: Can optionally include "publishInformation" 
 * - Response: success: true means asset was added to publish queue, NOT that it was actually published yet
 * - Defaults: If publishInformation is empty/omitted, publishes to all enabled destinations
 * 
 * Documentation: https://www.hannonhill.com/cascadecms/latest/developing-in-cascade/rest-api/operations.html#Publish
 */
async function publishPage(pageId, options = {}) {
  try {
    const url = `${API_BASE_URL}/publish/${pageId}`;

    if (DRY_RUN) {
      console.log(`  [DRY RUN] Would publish page ${pageId}`);
      return { success: true, dryRun: true };
    }

    // Send publishInformation in request body
    // Leave empty to publish to all enabled destinations in the site
    const publishPayload = {
      publishInformation: {
        // Optional: specify destinations array to publish to specific destinations only
        // destinations: [],
        // Optional: set to true to unpublish instead of publish
        unpublish: options.unpublish || false
      }
    };

    const response = await apiClient.post(
      url,
      publishPayload,
      {
        params: {
          u: USERNAME,
          p: PASSWORD,
        },
      },
    );

    if (!response.data.success) {
      throw new Error(`API returned failure: ${response.data.message}`);
    }

    console.log(`  ✓ Added to publish queue`);
    return { success: true, dryRun: false };
  } catch (error) {
    throw new Error(`Failed to publish page ${pageId}: ${error.message}`);
  }
}

/**
 * Load profile IDs from CSV export
 */
async function listProfilePages() {
  console.log("Loading profile IDs from CSV export...");
  const fs = require("fs");
  const csvPath = path.resolve(__dirname, "data", "Content_Inventory.csv");

  if (!fs.existsSync(csvPath)) {
    throw new Error(
      `Profile IDs CSV not found at ${csvPath}\n\n` +
        "Please export your profiles from Cascade CMS and save to: " +
        "scripts/data/Content_Inventory.csv\n\n" +
        "Required columns: 'Title' and 'Cascade Link' (or a column containing the ID)",
    );
  }

  const profilePages = [];

  try {
    const csvContent = fs.readFileSync(csvPath, "utf8");
    const lines = csvContent.split("\n");

    if (lines.length < 2) {
      throw new Error("CSV file is empty or missing header row");
    }

    // Parse CSV header
    const headers = lines[0].split(",").map((h) => h.trim().toLowerCase());
    const titleIndex = headers.findIndex((h) => h.includes("title"));
    const linkIndex = headers.findIndex(
      (h) => h.includes("cascade link") || h.includes("link"),
    );

    if (titleIndex === -1 || linkIndex === -1) {
      throw new Error(
        "CSV missing required columns: 'Title' and 'Cascade Link'",
      );
    }

    // Parse data rows
    let successCount = 0;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      const cols = line.split(",").map((c) => c.trim());
      const title = cols[titleIndex];
      const link = cols[linkIndex];

      if (!link) continue;

      // Extract ID from Cascade link URL
      // Format: https://belmont.cascadecms.com/entity/open.act?id=XXXXX&type=page
      const idMatch = link.match(/[?&]id=([a-f0-9]+)/i);
      if (!idMatch) {
        console.warn(`⚠ Could not extract ID from link: ${link}`);
        continue;
      }

      const id = idMatch[1];
      const slug = title.toLowerCase().replace(/\s+/g, "-");

      profilePages.push({
        id,
        slug,
        title: title || slug,
        hasMetaDescription: null, // Will check when reading full page
      });

      successCount++;
    }

    console.log(`Loaded ${successCount} profile IDs from CSV`);
    return profilePages;
  } catch (error) {
    console.error(`Error loading profiles: ${error.message}`);
    throw error;
  }
}

/**
 * Get full page data by ID
 */
async function getProfilePage(pageId) {
  try {
    const url = `${API_BASE_URL}/read/page/${pageId}`;

    const response = await apiClient.get(url, {
      params: {
        u: USERNAME,
        p: PASSWORD,
      },
    });

    if (DEBUG) {
      console.log(
        `  [DEBUG] GET /read/page/${pageId} response status: ${response.status}`,
      );
    }

    if (!response.data.success) {
      throw new Error(
        `API returned failure: ${response.data.message || "Unknown error"}`,
      );
    }

    if (!response.data.asset || !response.data.asset.page) {
      throw new Error(
        `API response missing asset.page: ${JSON.stringify(response.data).substring(0, 100)}`,
      );
    }

    return response.data.asset.page;
  } catch (error) {
    throw new Error(`Failed to fetch page ${pageId}: ${error.message}`);
  }
}

/**
 * Extract profile name, title, and department from structured data
 * Used as fallback when biography is empty
 * 
 * Structure: structuredData.structuredDataNodes contains a "profile" group with:
 * - firstName
 * - lastName
 * - title (job title)
 * - unit (department/college)
 */
function extractProfileInfo(page) {
  if (!page.structuredData?.structuredDataNodes) {
    return null;
  }

  const nodes = page.structuredData.structuredDataNodes;
  const info = {
    firstName: null,
    lastName: null,
    title: null,
    department: null,
  };

  // Find the "profile" group which contains the profile information
  for (const node of nodes) {
    if (node.identifier === "profile" && node.structuredDataNodes) {
      // Extract fields directly from the profile group
      for (const fieldNode of node.structuredDataNodes) {
        if (fieldNode.identifier === "firstName") {
          info.firstName = fieldNode.text?.trim();
        }
        if (fieldNode.identifier === "lastName") {
          info.lastName = fieldNode.text?.trim();
        }
        if (fieldNode.identifier === "title") {
          info.title = fieldNode.text?.trim();
        }
        // Unit is the department/college field
        if (fieldNode.identifier === "unit") {
          // Unit text may contain "::CONTENT-XML-SELECTOR::" markers, clean them up
          let unitText = fieldNode.text?.trim();
          if (unitText) {
            unitText = unitText.replace(/::CONTENT-XML-SELECTOR::/g, "").trim();
          }
          info.department = unitText;
        }
      }
    }
  }

  // Return null if we couldn't find at least a name
  if (!info.firstName && !info.lastName) {
    return null;
  }

  return info;
}

/**
 * Extract biography text from page structured data
 * Looks for the first Text widget row which contains the biography content
 */
function extractBiographyText(page) {
  if (!page.structuredData?.structuredDataNodes) {
    return null;
  }

  // Find all Text rows (rows with type='Text')
  const textRows = page.structuredData.structuredDataNodes.filter(node =>
    node.identifier === "row" &&
    node.structuredDataNodes?.some(n => n.identifier === "type" && n.text === "Text")
  );

  // Return the content from the first Text row
  for (const row of textRows) {
    const contentNode = row.structuredDataNodes?.find(n => n.identifier === "content");
    if (contentNode && contentNode.text && contentNode.text.trim()) {
      return contentNode.text;
    }
  }

  return null;
}

/**
 * Create a fallback metaDescription when biography is empty
 * Uses: First Name Last Name, Title, Department
 */
function createFallbackDescription(profileInfo) {
  if (!profileInfo) {
    return null;
  }

  const parts = [];

  // Build name
  const name = [profileInfo.firstName, profileInfo.lastName]
    .filter(Boolean)
    .join(" ");
  if (name) {
    parts.push(name);
  }

  // Add title
  if (profileInfo.title) {
    parts.push(profileInfo.title);
  }

  // Add department
  if (profileInfo.department) {
    parts.push("at " + profileInfo.department);
  }

  return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * Decode HTML entities to their actual characters
 * Handles named entities and numeric character references
 */
function decodeHtmlEntities(text) {
  // Create a temporary element to leverage browser's HTML parsing
  const element = require('util').TextDecoder ? new (require('util').TextDecoder)() : null;
  
  // Mapping of common HTML entities
  const htmlEntityMap = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#039;': "'",
    '&apos;': "'",
    '&rsquo;': "'",
    '&lsquo;': "'",
    '&rdquo;': '"',
    '&ldquo;': '"',
    '&nbsp;': ' ',
    '&mdash;': '—',
    '&ndash;': '–',
    '&bull;': '•',
    '&hellip;': '…',
    '&copy;': '©',
    '&reg;': '®',
    '&trade;': '™',
    '&deg;': '°',
    '&times;': '×',
    '&divide;': '÷',
    '&euro;': '€',
    '&pound;': '£',
    '&yen;': '¥',
    '&cent;': '¢',
  };

  let result = text;

  // Replace named entities
  for (const [entity, char] of Object.entries(htmlEntityMap)) {
    result = result.replace(new RegExp(entity.replace(/&/g, '\\&'), 'g'), char);
  }

  // Handle numeric entities &#123; and &#xAB;
  result = result.replace(/&#(\d+);/g, (match, code) => {
    return String.fromCharCode(parseInt(code, 10));
  });

  result = result.replace(/&#x([A-Fa-f0-9]+);/g, (match, code) => {
    return String.fromCharCode(parseInt(code, 16));
  });

  // Handle any remaining unnamed entities by removing them (fallback)
  result = result.replace(/&[a-zA-Z]+;/g, '');

  return result;
}

/**
 * Extract first sentence from HTML/text content
 * Skips short sentences (like honorifics "Dr." or degree abbreviations "Ph.D.", "M.D.", "M.A.", etc.)
 * and returns the first sentence with more than 3 words for a meaningful description
 */
function extractFirstSentence(htmlText) {
  if (!htmlText) return null;

  // Strip HTML tags and decode entities
  let plainText = htmlText
    .replace(/<[^>]*>/g, " ") // Remove HTML tags
    .replace(/\s+/g, " ") // Collapse whitespace first
    .trim();

  // Decode HTML entities to actual characters
  plainText = decodeHtmlEntities(plainText);

  if (!plainText) return null;

  // Remove "Biography" word from the beginning if present
  plainText = plainText.replace(/^Biography\s+/i, "").trim();

  if (!plainText) return null;

  // Temporarily replace common degree abbreviations to avoid splitting on their periods
  // This preserves them in the final output while preventing sentence boundary splits
  const degreePattern = /\b(Ph\.D|M\.D|M\.A|M\.S|B\.S|B\.A|M\.B\.A|D\.D\.S|D\.V\.M|L\.L\.B|J\.D|D\.O|D\.P\.M|Psy\.D|M\.Ed|Ed\.D|D\.Sc|D\.Eng)\b/gi;
  const degrees = [];
  let processedText = plainText.replace(degreePattern, (match) => {
    degrees.push(match);
    return `__DEGREE${degrees.length - 1}__`;
  });

  // Find all sentences (ending with . ! or ?)
  const sentences = processedText.match(/[^.!?]+[.!?]/g) || [];

  // Return first sentence with more than 3 words
  for (let sentenceMatch of sentences) {
    // Restore degree abbreviations
    for (let i = 0; i < degrees.length; i++) {
      sentenceMatch = sentenceMatch.replace(`__DEGREE${i}__`, degrees[i]);
    }

    const sentence = sentenceMatch.trim();
    const wordCount = sentence.split(/\s+/).filter((w) => w.length > 0).length;

    if (wordCount > 3) {
      return sentence;
    }
  }

  // Fallback: if no sentence with >3 words found, take first 160 characters
  // Restore degrees in fallback text too
  let fallbackText = plainText;
  if (plainText.length > 160) {
    fallbackText = plainText.substring(0, 160).trim();
  }

  return fallbackText;
}

/**
 * Update profile description field
 * IMPORTANT: Must send entire page object back to avoid data loss
 * Cascade API requires: id, contentTypeId, parentFolderPath/Id, siteName/Id, structuredData, AND metadata
 */
async function updateProfileDescription(page, description) {
  try {
    const url = `${API_BASE_URL}/edit/${page.id}`;

    // Build complete update payload with all required fields
    const updatePayload = {
      asset: {
        page: {
          id: page.id,
          contentTypeId: page.contentTypeId,
          parentFolderPath: page.parentFolderPath,
          siteName: page.siteName,
          // Include complete structured data to prevent data loss
          structuredData: page.structuredData,
          // Update metadata while preserving all other metadata fields
          metadata: {
            ...page.metadata,
            metaDescription: description,
          },
        },
      },
    };

    if (DRY_RUN) {
      console.log(`  [DRY RUN] Would update metaDescription: "${description}"`);
      return { success: true, dryRun: true };
    }

    const response = await apiClient.post(url, updatePayload, {
      params: {
        u: USERNAME,
        p: PASSWORD,
      },
    });

    if (!response.data.success) {
      throw new Error(`API returned failure: ${response.data.message}`);
    }

    console.log(`  ✓ Updated metaDescription: "${description}"`);
    return { success: true, dryRun: false };
  } catch (error) {
    throw new Error(`Failed to update page ${page.id}: ${error.message}`);
  }
}

/**
 * Process a single profile
 */
async function processProfile(profileSummary) {
  const { id, slug } = profileSummary;

  try {
    console.log(`\nProcessing: ${slug}`);

    // Fetch full page data
    const page = await getProfilePage(id);

    // Check if page already has a metaDescription set
    const currentDescription = page.metadata?.metaDescription;
    if (currentDescription && currentDescription.trim() && !FORCE_UPDATE) {
      console.log(`  ⊘ metaDescription already set: "${currentDescription}"`);
      return {
        slug,
        success: false,
        skipped: true,
        reason: "metaDescription already present",
      };
    }

    if (currentDescription && currentDescription.trim() && FORCE_UPDATE) {
      console.log(`  ⚡ FORCE_UPDATE: Re-processing (current: "${currentDescription}")`);
    }

    // Extract biography
    const biographyHtml = extractBiographyText(page);
    let metaDescription = null;

    // If biography exists, extract first sentence
    if (biographyHtml) {
      const firstSentence = extractFirstSentence(biographyHtml);
      if (!firstSentence) {
        return {
          slug,
          success: false,
          error: "Could not extract first sentence from Biography",
        };
      }
      metaDescription = firstSentence;
      console.log(`  📝 Using biography extract`);
    } else {
      // Biography is empty, use fallback (name + title + department)
      const profileInfo = extractProfileInfo(page);
      const fallbackDescription = createFallbackDescription(profileInfo);

      if (!fallbackDescription) {
        return {
          slug,
          success: false,
          error: "No Biography found and could not create fallback description from profile info",
        };
      }

      metaDescription = fallbackDescription;
      console.log(`  ℹ️  Using fallback description (no biography found)`);
    }

    // Update profile description
    const result = await updateProfileDescription(page, metaDescription);

    if (!result.success) {
      return {
        slug,
        success: false,
        error: "Failed to update metaDescription",
        timestamp: new Date().toISOString(),
      };
    }

    // Publish the page
    const publishResult = await publishPage(page.id);

    if (!publishResult.success) {
      return {
        slug,
        success: false,
        error: "Updated metaDescription but failed to publish",
        pageId: page.id,
        timestamp: new Date().toISOString(),
      };
    }

    return {
      slug,
      success: true,
      description: metaDescription,
      pageId: page.id,
      published: true,
      usedFallback: !biographyHtml,
      timestamp: new Date().toISOString(),
    };
  } catch (error) {
    return {
      slug,
      success: false,
      error: error.message,
      timestamp: new Date().toISOString(),
    };
  }
}

/**
 * Process profiles in batches
 */
async function processBatch(profiles) {
  const results = [];

  for (const profile of profiles) {
    const result = await processProfile(profile);
    results.push(result);
  }

  return results;
}

/**
 * Load existing results
 */
function loadExistingResults() {
  let successResults = [];
  let errorResults = [];

  if (fs.existsSync(OUTPUT_LOG)) {
    try {
      successResults = JSON.parse(fs.readFileSync(OUTPUT_LOG, "utf8"));
    } catch (e) {
      console.warn("Warning: Could not load existing success results");
    }
  }

  if (fs.existsSync(ERROR_LOG)) {
    try {
      errorResults = JSON.parse(fs.readFileSync(ERROR_LOG, "utf8"));
    } catch (e) {
      console.warn("Warning: Could not load existing error results");
    }
  }

  return { successResults, errorResults };
}

/**
 * Main function
 */
async function main() {
  console.log("\n=== Profile metaDescription Update ===");
  console.log(`API Base URL: ${API_BASE_URL}`);
  console.log(`Site Name: ${SITE_NAME}`);
  console.log(`Batch Size: ${BATCH_SIZE}`);
  console.log(
    `Mode: ${DRY_RUN ? "🟡 DRY RUN (preview)" : "🔴 LIVE (will update)"}`,
  );
  console.log(`Force Update: ${FORCE_UPDATE ? "✓ ON (reprocessing all profiles)" : "✗ OFF"}`);
  console.log(`Debug: ${DEBUG ? "✓ ON" : "✗ OFF"}\n`);

  // Validate credentials
  if (!USERNAME || !PASSWORD) {
    console.error(
      "ERROR: CASCADE_USER and CASCADE_PASSWORD environment variables required",
    );
    process.exit(1);
  }

  try {
    // Load all Profile pages
    const allProfiles = await listProfilePages();
    let profilesToProcess = allProfiles.filter((p) => !p.hasMetaDescription);

    // If FORCE_UPDATE is enabled, include already-updated profiles
    if (FORCE_UPDATE) {
      profilesToProcess = allProfiles;
      console.log(`⚠ FORCE_UPDATE enabled - will re-process ALL profiles including previously updated ones`);
    }

    // Limit to MAX_PROFILES if specified
    if (MAX_PROFILES) {
      profilesToProcess = profilesToProcess.slice(0, MAX_PROFILES);
      console.log(
        `⚠ Limited to first ${MAX_PROFILES} profiles (set MAX_PROFILES env var to change)`,
      );
    }

    console.log(
      `Profiles to process: ${profilesToProcess.length} of ${allProfiles.length}\n`,
    );

    if (profilesToProcess.length === 0) {
      console.log("✓ No profiles to process!");
      return;
    }

    // Load existing results
    const { successResults, errorResults } = loadExistingResults();

    // Process in batches
    const batchResults = [];
    for (let i = 0; i < profilesToProcess.length; i += BATCH_SIZE) {
      const batch = profilesToProcess.slice(i, i + BATCH_SIZE);
      const batchNum = Math.floor(i / BATCH_SIZE) + 1;
      const totalBatches = Math.ceil(profilesToProcess.length / BATCH_SIZE);

      console.log(`\n--- Batch ${batchNum}/${totalBatches} ---`);
      const results = await processBatch(batch);
      batchResults.push(...results);

      // Delay between batches
      if (i + BATCH_SIZE < profilesToProcess.length) {
        console.log(`Waiting ${DELAY_BETWEEN_BATCHES}ms before next batch...`);
        await sleep(DELAY_BETWEEN_BATCHES);
      }
    }

    // Separate results
    const newSuccesses = batchResults.filter((r) => r.success && !r.skipped);
    const newErrors = batchResults.filter((r) => !r.success && !r.skipped);
    const skipped = batchResults.filter((r) => r.skipped);

    // Combine with existing results
    const allSuccesses = [...successResults, ...newSuccesses];
    const allErrors = [...errorResults, ...newErrors];

    // Save results
    fs.writeFileSync(OUTPUT_LOG, JSON.stringify(allSuccesses, null, 2));
    fs.writeFileSync(ERROR_LOG, JSON.stringify(allErrors, null, 2));

    // Summary
    console.log("\n=== UPDATE SUMMARY ===");
    console.log(`Processed: ${profilesToProcess.length} profiles`);
    console.log(`Successful: ${newSuccesses.length}`);
    console.log(`Errors: ${newErrors.length}`);
    console.log(`Skipped: ${skipped.length}`);
    if (profilesToProcess.length > 0) {
      const rate = (
        (newSuccesses.length / profilesToProcess.length) *
        100
      ).toFixed(2);
      console.log(`Success Rate: ${rate}%`);
    }
    console.log(`\nCumulative Totals:`);
    console.log(`  Total Successfully Updated: ${allSuccesses.length}`);
    console.log(`  Total Failed: ${allErrors.length}`);
    
    // Show first error if there are any
    if (newErrors.length > 0) {
      console.log(`\n⚠️  First error encountered:`);
      const firstError = newErrors[0];
      console.log(`  Profile: ${firstError.slug}`);
      console.log(`  Error: ${firstError.error}`);
      console.log(`  (Check errors log for all issues)`);
    }
    
    console.log(`\nResults saved to:`);
    console.log(`  Success: ${OUTPUT_LOG}`);
    console.log(`  Errors: ${ERROR_LOG}\n`);
  } catch (error) {
    console.error("\n✗ Script failed:", error.message);
    process.exit(1);
  }
}

// Run the script
main();
