const axios = require('axios');

const LEETCODE_API = 'https://leetcode.com/graphql';

const LC_HEADERS = {
  'Content-Type': 'application/json',
  'Referer': 'https://leetcode.com/',
  'Origin': 'https://leetcode.com',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
};

const fetchQuestionDetails = async (titleSlug) => {
  const query = `
    query questionData($titleSlug: String!) {
      question(titleSlug: $titleSlug) {
        questionFrontendId
        title
        titleSlug
        content
        difficulty
        topicTags { name slug }
        codeSnippets { lang langSlug code }
        sampleTestCase
        exampleTestcases
        hints
        metaData
      }
    }
  `;

  const response = await axios.post(
    LEETCODE_API,
    { query, variables: { titleSlug } },
    { headers: { ...LC_HEADERS, Referer: `https://leetcode.com/problems/${titleSlug}/` } }
  );

  const q = response.data?.data?.question;
  if (!q) throw new Error(`No data for ${titleSlug}`);
  return q;
};

const parseTestCases = (q) => {
  try {
    const meta = JSON.parse(q.metaData || '{}');
    const functionName = meta.name || 'solution';
    const params = meta.params || [];

    const exampleLines = (q.exampleTestcases || q.sampleTestCase || '')
      .split('\n')
      .filter((l) => l.trim() !== '');
    const paramCount = params.length || 1;

    const testCases = [];
    for (let i = 0; i < exampleLines.length; i += paramCount) {
      const input = exampleLines.slice(i, i + paramCount).join(', ');
      testCases.push({ input, output: 'JUDGE_PENDING', isHidden: false });
    }

    return { functionName, params, testCases };
  } catch {
    return { functionName: 'solution', params: [], testCases: [] };
  }
};

module.exports = {
  fetchQuestionDetails,
  parseTestCases
};
