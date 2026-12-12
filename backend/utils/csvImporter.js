const fs = require('fs');
const path = require('path');
const Question = require('../models/Question');

const DEFAULT_CSV_PATH = path.resolve(__dirname, '../../leetcode_file/leetcode.csv');

/**
 * Parse an RFC4180 CSV string into a 2D array of fields.
 */
function parseCSV(str) {
  const rows = [];
  let row = [];
  let val = '';
  let inQuotes = false;

  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    const next = str[i + 1];

    if (inQuotes) {
      if (c === '"' && next === '"') {
        val += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        val += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(val);
      val = '';
    } else if (c === '\r' && next === '\n') {
      row.push(val);
      rows.push(row);
      row = [];
      val = '';
      i++;
    } else if (c === '\n') {
      row.push(val);
      rows.push(row);
      row = [];
      val = '';
    } else {
      val += c;
    }
  }

  if (val.length || row.length) {
    row.push(val);
    rows.push(row);
  }
  return rows;
}

/**
 * Calculate a skill rating from difficulty and acceptance percentage.
 */
function computeRating(difficulty, acceptanceStr) {
  const acc = Math.min(100, Math.max(0, parseFloat(acceptanceStr) || 50));
  const ranges = {
    Easy: [600, 950],
    Medium: [1000, 1450],
    Hard: [1500, 2000],
  };
  const [min, max] = ranges[difficulty] || [1000, 1450];
  return Math.round(max - (acc / 100) * (max - min));
}

/**
 * Strip "varName = " prefixes from LeetCode example inputs while respecting brackets/quotes.
 * e.g. "nums = [2,7,11,15], target = 9" -> "[2,7,11,15], 9"
 */
function stripParamNames(rawInput) {
  const args = [];
  let current = '';
  let depth = 0;
  let inQuote = null;

  for (let i = 0; i < rawInput.length; i++) {
    const ch = rawInput[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote && rawInput[i - 1] !== '\\') inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      current += ch;
    } else if (ch === '[' || ch === '{' || ch === '(') {
      depth++;
      current += ch;
    } else if (ch === ']' || ch === '}' || ch === ')') {
      depth--;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) args.push(current.trim());

  return args
    .map((arg) => arg.replace(/^[a-zA-Z_]\w*\s*=\s*/, '').trim())
    .join(', ');
}

/**
 * Extract clean description, examples, constraints, and testCases from problem_description.
 */
function parseDescription(rawDesc) {
  const cleanText = (rawDesc || '').replace(/\u00a0/g, ' ').trim();

  // Extract examples using Input: / Output: / optional Explanation:
  const examples = [];
  const testCases = [];
  const exampleRegex = /Input:\s*([^\n]+)\s*\n\s*Output:\s*([^\n]+)(?:\s*\n\s*Explanation:\s*([^\n]+))?/gi;

  let match;
  while ((match = exampleRegex.exec(cleanText)) !== null) {
    const rawInput = match[1].trim();
    const output = match[2].trim();
    const explanation = match[3] ? match[3].trim() : undefined;

    examples.push({ input: rawInput, output, ...(explanation ? { explanation } : {}) });
    const parsedInput = stripParamNames(rawInput);
    if (parsedInput && output) {
      testCases.push({ input: parsedInput, output, isHidden: false });
    }
  }

  // Extract constraints section if present
  const constraints = [];
  const constraintsSplit = cleanText.split(/Constraints:\s*\n/i);
  if (constraintsSplit.length > 1) {
    const lines = constraintsSplit[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || /^Follow-up:/i.test(trimmed)) break;
      constraints.push(trimmed);
    }
  }

  // Keep main problem statement before "Example 1:" for cleaner display
  const mainDesc = cleanText.split(/\n\s*Example\s*1\s*:/i)[0].trim() || cleanText;

  return {
    description: mainDesc,
    examples: examples.slice(0, 3),
    constraints,
    testCases: testCases.slice(0, 5),
  };
}

/**
 * Import free LeetCode questions from CSV into MongoDB via bulkWrite upsert.
 */
async function importQuestionsFromCsv(csvPath = DEFAULT_CSV_PATH) {
  if (!fs.existsSync(csvPath)) {
    throw new Error(`CSV file not found at: ${csvPath}`);
  }

  const content = fs.readFileSync(csvPath, 'utf8');
  const rows = parseCSV(content);
  if (rows.length < 2) {
    throw new Error('CSV file is empty or invalid');
  }

  const header = rows[0].map((h) => h.trim());
  const idx = (name) => header.indexOf(name);

  const iPremium = idx('is_premium');
  const iTitle = idx('title');
  const iDesc = idx('problem_description');
  const iDiff = idx('difficulty');
  const iAcc = idx('acceptance');
  const iUrl = idx('problem_URL');

  const ops = [];
  let skippedPremium = 0;
  let skippedNoTests = 0;

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (row.length < header.length) continue;

    if (String(row[iPremium]).toUpperCase() === 'TRUE') {
      skippedPremium++;
      continue;
    }

    const rawTitle = (row[iTitle] || '').trim();
    const url = (row[iUrl] || '').trim();
    const difficulty = (row[iDiff] || 'Medium').trim();
    const slugMatch = url.match(/\/problems\/([^/?#]+)/i);
    const leetcodeSlug = slugMatch ? slugMatch[1].toLowerCase() : '';

    if (!rawTitle || !leetcodeSlug) continue;

    const titleMatch = rawTitle.match(/^(\d+)\.\s*(.+)$/);
    const leetcodeId = titleMatch ? titleMatch[1] : '';
    const title = titleMatch ? titleMatch[2].trim() : rawTitle;

    const { description, examples, constraints, testCases } = parseDescription(row[iDesc]);
    if (testCases.length === 0) {
      skippedNoTests++;
      continue;
    }

    const rating = computeRating(difficulty, row[iAcc]);
    const timeLimit = difficulty === 'Hard' ? 2700 : difficulty === 'Medium' ? 1500 : 900;

    ops.push({
      updateOne: {
        filter: { leetcodeSlug },
        update: {
          $set: {
            title,
            leetcodeId,
            leetcodeSlug,
            officialLink: url,
            difficulty,
            rating,
            source: 'LeetCode',
            description,
            examples,
            constraints,
            timeLimit,
          },
          // Preserve existing starterCode/functionName/testCases if already hydrated or hand-seeded
          $setOnInsert: {
            testCases,
            functionName: 'solution',
            starterCode: {},
          },
        },
        upsert: true,
      },
    });
  }

  let upserted = 0;
  let modified = 0;
  const BATCH_SIZE = 500;

  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const batch = ops.slice(i, i + BATCH_SIZE);
    const res = await Question.bulkWrite(batch, { ordered: false });
    upserted += res.upsertedCount || 0;
    modified += res.modifiedCount || 0;
  }

  const totalInDB = await Question.countDocuments();
  return {
    processed: ops.length,
    upserted,
    modified,
    skippedPremium,
    skippedNoTests,
    totalInDB,
  };
}

// Allow running directly: node backend/utils/csvImporter.js
if (require.main === module) {
  const dns = require('dns');
  if (dns.setDefaultResultOrder) {
    dns.setDefaultResultOrder('ipv4first');
  }
  dns.setServers(['8.8.8.8', '1.1.1.1']);
  const dotenv = require('dotenv');
  const mongoose = require('mongoose');
  dotenv.config({ path: path.resolve(__dirname, '../.env') });

  (async () => {
    try {
      await mongoose.connect(process.env.MONGO_URI);
      console.log('MongoDB connected. Importing CSV...');
      const stats = await importQuestionsFromCsv(process.argv[2] || DEFAULT_CSV_PATH);
      console.log('CSV Import Complete:', stats);
      process.exit(0);
    } catch (err) {
      console.error('CSV Import Failed:', err);
      process.exit(1);
    }
  })();
}

module.exports = { importQuestionsFromCsv, computeRating, parseDescription };
