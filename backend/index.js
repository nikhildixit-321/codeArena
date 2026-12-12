const dotenv = require('dotenv');
dotenv.config();
const dns = require('dns');
// Force IPv4 and reliable public DNS for Atlas SRV/TXT lookups on Windows networks
if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}
dns.setServers(['8.8.8.8', '1.1.1.1']);
const express = require('express');
const mongoose = require('mongoose');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const passport = require('passport');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const morgan = require('morgan');
const compression = require('compression');
const http = require('http');
const { Server } = require('socket.io');
require('./config/passport');
const authRoutes = require('./routes/auth');
const questionRoutes = require('./routes/questions');
const executeRoutes = require('./routes/execute');

const app = express();
app.use(compression());
const server = http.createServer(app);
const allowedOrigins = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',').map(o => o.trim())
  : ['http://localhost:5173'];

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST'],
    credentials: true
  },
  // Render proxy keeps connections alive up to 55s — set ping below that
  pingTimeout: 30000,       // 30s — how long to wait for pong before closing
  pingInterval: 10000,      // 10s — send ping every 10s to keep connection alive
  upgradeTimeout: 10000,    // 10s for polling→websocket upgrade
  allowEIO3: true,          // Support older socket.io clients
  transports: ['polling', 'websocket'], // Allow both, polling first (Render-friendly)
});

// Middleware - Allow all origins temporarily for debugging
app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(morgan('dev'));
app.use('/uploads', express.static('uploads'));

// Session management
app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: (MongoStore.default || MongoStore).create({
    mongoUrl: process.env.MONGO_URI,
    collectionName: 'sessions'
  }),
  cookie: {
    maxAge: 1000 * 60 * 60 * 24, // 1 day
    secure: process.env.NODE_ENV === 'production', // Set to false for development
    httpOnly: true,
    sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax' // 'none' for cross-origin in production, 'lax' for development
  }
}));

// Passport initialization
app.use(passport.initialize());
app.use(passport.session());

// Database connection
const connectDB = async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log('MongoDB Connected successfully');
  } catch (err) {
    console.error('MongoDB Connection Error:', err.message);
    // Exit if cannot connect to DB
    if (err.code === 'ENOTFOUND') {
      console.error('DNS Error: Could not resolve MongoDB host. Please check your internet connection and DNS settings.');
    }
    process.exit(1);
  }
};

connectDB();

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/questions', questionRoutes);
app.use('/api/execute', executeRoutes);
app.use('/api/match', require('./routes/matchRoutes'));
app.use('/api/users', require('./routes/users'));

// Basic route
app.get('/', (req, res) => {
  res.send('CodeGame API is running...');
});

const { executeCode } = require('./utils/judge');
const { submitToLeetCode } = require('./utils/leetcode');
const { fetchQuestionDetails, parseTestCases } = require('./utils/leetcodeSync');
const Match = require('./models/Match');
const Question = require('./models/Question');
const User = require('./models/User');

// Matchmaking Queue
let waitingQueue = [];

// Lazily fetch starterCode & functionName once for CSV-imported questions
async function ensureStarterCode(question) {
  if (!question || question.starterCode?.javascript) return question;

  const langMap = {
    javascript: ['javascript'],
    python: ['python', 'python3'],
    cpp: ['c++', 'cpp'],
    java: ['java']
  };

  let starterCode = {};
  let functionName = question.functionName || 'solution';

  if (question.leetcodeSlug) {
    try {
      const details = await fetchQuestionDetails(question.leetcodeSlug);
      const parsed = parseTestCases(details);
      if (parsed.functionName) functionName = parsed.functionName;

      for (const [ourLang, lcLangs] of Object.entries(langMap)) {
        const snippet = details.codeSnippets?.find(
          (s) => lcLangs.includes(s.lang.toLowerCase()) || lcLangs.includes(s.langSlug.toLowerCase())
        );
        if (snippet) starterCode[ourLang] = snippet.code;
      }

      if (Object.keys(starterCode).length > 0) {
        await Question.findByIdAndUpdate(question._id, {
          $set: { starterCode, functionName }
        });
        return { ...question, starterCode, functionName };
      }
    } catch (err) {
      console.warn(`Starter code hydration skipped for ${question.leetcodeSlug}:`, err.message);
    }
  }

  // Graceful fallback if API is unreachable
  starterCode = {
    javascript: `function ${functionName}() {\n  // Write your solution here\n}`,
    python: `class Solution:\n    def ${functionName}(self):\n        pass`,
    cpp: `class Solution {\npublic:\n    // Write your solution here\n};`,
    java: `class Solution {\n    // Write your solution here\n}`
  };
  return { ...question, starterCode, functionName };
}

// ─────────────────────────────────────────────────────────────────────────
// SMART QUESTION PICKER (DB-first using 2000+ CSV-imported questions)
// Tiers: ±150 rank + unplayed → ±350 rank + unplayed → any unplayed → any
// ─────────────────────────────────────────────────────────────────────────
async function pickQuestion(user1Id, user2Id, avgRating) {
  const [u1, u2] = await Promise.all([
    User.findById(user1Id).select('playedQuestions'),
    User.findById(user2Id).select('playedQuestions')
  ]);

  const playedIds = [
    ...(u1?.playedQuestions || []),
    ...(u2?.playedQuestions || [])
  ].map((id) => new mongoose.Types.ObjectId(id));

  const baseFilter = { 'testCases.0': { $exists: true } };
  const unplayedFilter = playedIds.length ? { _id: { $nin: playedIds } } : {};

  const tiers = [
    // Tier 1: Tight rank match (±150) + unplayed
    {
      ...baseFilter,
      ...unplayedFilter,
      rating: { $gte: Math.max(0, avgRating - 150), $lte: avgRating + 150 }
    },
    // Tier 2: Wider rank match (±350) + unplayed
    {
      ...baseFilter,
      ...unplayedFilter,
      rating: { $gte: Math.max(0, avgRating - 350), $lte: avgRating + 350 }
    },
    // Tier 3: Any unplayed question
    ...(playedIds.length ? [{ ...baseFilter, ...unplayedFilter }] : []),
    // Tier 4: Purely random fallback
    baseFilter
  ];

  for (const matchFilter of tiers) {
    const results = await Question.aggregate([
      { $match: matchFilter },
      { $sample: { size: 1 } }
    ]);
    if (results.length > 0) {
      return ensureStarterCode(results[0]);
    }
  }

  return null;
}

// Record played question for both players after a match starts
async function markQuestionPlayed(user1Id, user2Id, questionId) {
  await Promise.all([
    User.findByIdAndUpdate(user1Id, { $addToSet: { playedQuestions: questionId } }),
    User.findByIdAndUpdate(user2Id, { $addToSet: { playedQuestions: questionId } })
  ]);
}

// Socket.io connection logic
io.on('connection', (socket) => {

  // Identity event to track user data on socket
  socket.on('identify', ({ userId, rating, username }) => {
    socket.data.userId = userId;
    socket.data.rating = rating;
    socket.data.username = username;
  });

  socket.on('joinMatchRoom', async ({ matchId }) => {
    try {
      socket.join(`match_${matchId}`);

      // Update the match document with the new socketId to prevent accidental disconnect penalties
      const match = await Match.findById(matchId);
      if (match && match.status === 'active') {
        const userId = socket.data.userId;
        if (userId) {
          const playerIndex = match.players.findIndex(p => p.user.toString() === userId.toString());
          if (playerIndex !== -1) {
            match.players[playerIndex].socketId = socket.id;
            await match.save();
          }
        }
      }
    } catch (err) {
      console.error('joinMatchRoom error:', err);
    }
  });

  socket.on('sendFriendChallenge', async ({ challengerId, friendId }) => {
    try {
      const challenger = await User.findById(challengerId);
      if (!challenger) return;

      const friend = await User.findById(friendId);
      if (!friend) return;

      // Find friend's socket
      const sockets = await io.fetchSockets();
      const friendSocket = sockets.find(s => s.data.userId?.toString() === friendId.toString());

      if (friendSocket) {
        friendSocket.emit('incomingFriendChallenge', {
          challengerId: challenger._id,
          username: challenger.username,
          rating: challenger.rating,
          avatar: challenger.avatar
        });
      }
    } catch (err) {
      console.error('Friend challenge error:', err);
    }
  });

  socket.on('joinQueue', async ({ userId }) => {
    try {
      const user = await User.findById(userId);
      if (!user) return;

      const player = {
        userId: user._id,
        socketId: socket.id,
        rating: user.rating,
        username: user.username
      };

      // Update socket data if not already set
      socket.data.userId = user._id;
      socket.data.rating = user.rating;

      // Check if user is already in queue
      if (waitingQueue.find(p => p.userId.toString() === userId.toString())) return;

      // Find match
      const opponent = waitingQueue.find(p => Math.abs(p.rating - user.rating) <= 200);

      if (opponent) {
        // Remove opponent from queue
        waitingQueue = waitingQueue.filter(p => p.userId.toString() !== opponent.userId.toString());

        // Smart unique question picker — never repeat for either player
        const avgRating = (user.rating + (opponent.rating || 600)) / 2;
        const question = await pickQuestion(user._id, opponent.userId, avgRating);

        if (!question) {
          socket.emit('error', { message: 'No questions available. Please try again.' });
          return;
        }

        // Duration strictly based on difficulty
        const DURATION_MAP = { Easy: 15 * 60, Medium: 25 * 60, Hard: 45 * 60 };
        const duration = DURATION_MAP[question.difficulty] || 15 * 60;

        // Create match
        const newMatch = await Match.create({
          players: [
            { user: opponent.userId, socketId: opponent.socketId, status: 'ready' },
            { user: user._id, socketId: socket.id, status: 'ready' }
          ],
          question: question._id,
          status: 'active',
          startTime: new Date()
        });

        // Mark question as played for both players
        await markQuestionPlayed(user._id, opponent.userId, question._id);

        const matchDataBase = {
          matchId: newMatch._id,
          question,
          duration
        };

        io.to(opponent.socketId).emit('matchFound', {
          ...matchDataBase,
          opponent: { username: user.username, rating: user.rating }
        });
        io.to(socket.id).emit('matchFound', {
          ...matchDataBase,
          opponent: { username: opponent.username, rating: opponent.rating }
        });

        // Server-side Match Auto-Ending
        setTimeout(async () => {
          const m = await Match.findById(newMatch._id);
          if (m && m.status === 'active') {
            m.status = 'completed';
            m.endTime = new Date();

            // Deciding winner by score or tie-break
            const p1 = m.players[0];
            const p2 = m.players[1];
            let winnerId = null;

            if ((p1.score || 0) > (p2.score || 0)) winnerId = p1.user;
            else if ((p2.score || 0) > (p1.score || 0)) winnerId = p2.user;
            else if ((p1.score || 0) === (p2.score || 0) && (p1.score || 0) > 0) {
              winnerId = (p1.executionTime || Infinity) < (p2.executionTime || Infinity) ? p1.user : p2.user;
            }

            m.winner = winnerId;
            let ratingChanges = [];

            if (winnerId) {
              const winner = await User.findById(winnerId);
              const loserId = m.players.find(p => p.user.toString() !== winnerId.toString()).user;
              const loser = await User.findById(loserId);

              if (winner && loser) {
                winner.rating += 20;
                winner.matchesPlayed += 1;
                winner.matchesWon += 1;
                await winner.save();

                loser.rating = Math.max(0, loser.rating - 12);
                loser.matchesPlayed += 1;
                await loser.save();

                ratingChanges = [
                  { userId: winnerId, change: 20 },
                  { userId: loserId.toString(), change: -12 }
                ];
              }
            }

            await m.save();
            io.to(`match_${newMatch._id}`).emit('matchEnded', {
              reason: 'TIMEOUT',
              winner: winnerId,
              ratingChanges
            });
          }
        }, duration * 1000);
      } else {
        waitingQueue.push(player);
        socket.emit('waiting', { message: 'Searching for opponent...' });

        // Targeted Notification: Only notify users within +/- 150 rating range
        const sockets = await io.fetchSockets();
        const challengerRating = user.rating !== undefined ? user.rating : 600;

        for (const s of sockets) {
          // Skip if same socket or same user
          if (s.id === socket.id) continue;
          if (s.data.userId?.toString() === user._id.toString()) continue;

          const targetRating = s.data.rating !== undefined ? s.data.rating : 600;
          const ratingDiff = Math.abs(challengerRating - targetRating);

          if (ratingDiff <= 150) {
            console.log(`Sending challenge notification to socket ${s.id} (Rating: ${targetRating})`);
            s.emit('newChallenger', {
              challengerId: user._id,
              username: user.username,
              rating: user.rating,
              avatar: user.avatar
            });
          }
        }
      }
    } catch (err) {
      console.error('Matchmaking error:', err);
    }
  });

  socket.on('acceptChallenge', async ({ challengerId, acceptorId }) => {
    try {
      let challenger = waitingQueue.find(p => p.userId.toString() === challengerId.toString());

      if (!challenger) {
        // Check if user is online (for direct friend challenges)
        const sockets = await io.fetchSockets();
        const challengerSocket = sockets.find(s => s.data.userId?.toString() === challengerId.toString());
        if (challengerSocket) {
          challenger = {
            userId: challengerId,
            socketId: challengerSocket.id,
            rating: challengerSocket.data.rating || 600,
            username: challengerSocket.data.username || 'Challenger'
          };
        }
      }

      if (!challenger) {
        socket.emit('error', { message: 'Challenge no longer available' });
        return;
      }

      const acceptorUser = await User.findById(acceptorId);
      if (!acceptorUser) return;

      // Remove challenger from queue
      waitingQueue = waitingQueue.filter(p => p.userId.toString() !== challengerId.toString());

      // Smart unique question picker — same algorithm as main queue
      const avgRating = (acceptorUser.rating + (challenger.rating || 600)) / 2;
      const question = await pickQuestion(acceptorUser._id, challenger.userId, avgRating);

      if (!question) {
        socket.emit('error', { message: 'No questions available. Please try again.' });
        return;
      }

      // Duration based on difficulty
      const DURATION_MAP = { Easy: 15 * 60, Medium: 25 * 60, Hard: 45 * 60 };
      const duration = DURATION_MAP[question?.difficulty] || 15 * 60;

      // Create match
      const newMatch = await Match.create({
        players: [
          { user: challenger.userId, socketId: challenger.socketId, status: 'ready' },
          { user: acceptorUser._id, socketId: socket.id, status: 'ready' }
        ],
        question: question._id,
        status: 'active',
        startTime: new Date()
      });

      // Mark question as played for both players
      await markQuestionPlayed(acceptorUser._id, challenger.userId, question._id);

      // Join both players to a private room
      const matchRoom = `match_${newMatch._id}`;
      socket.join(matchRoom);

      const challengerSocket = io.sockets.sockets.get(challenger.socketId);
      if (challengerSocket) {
        challengerSocket.join(matchRoom);
      }

      const matchDataBase = {
        matchId: newMatch._id,
        question,
        duration
      };

      io.to(challenger.socketId).emit('matchFound', {
        ...matchDataBase,
        opponent: { username: acceptorUser.username, rating: acceptorUser.rating }
      });
      io.to(socket.id).emit('matchFound', {
        ...matchDataBase,
        opponent: { username: challenger.username, rating: challenger.rating }
      });

      // Server-side Match Auto-Ending
      setTimeout(async () => {
        const m = await Match.findById(newMatch._id);
        if (m && m.status === 'active') {
          m.status = 'completed';
          m.endTime = new Date();

          const p1 = m.players[0];
          const p2 = m.players[1];
          let winnerId = null;

          if ((p1.score || 0) > (p2.score || 0)) winnerId = p1.user;
          else if ((p2.score || 0) > (p1.score || 0)) winnerId = p2.user;
          else if ((p1.score || 0) === (p2.score || 0) && (p1.score || 0) > 0) {
            winnerId = (p1.executionTime || Infinity) < (p2.executionTime || Infinity) ? p1.user : p2.user;
          }

          m.winner = winnerId;
          let ratingChanges = [];

          if (winnerId) {
            const winner = await User.findById(winnerId);
            const loserId = m.players.find(p => p.user.toString() !== winnerId.toString()).user;
            const loser = await User.findById(loserId);

            if (winner && loser) {
              winner.rating += 20;
              winner.matchesPlayed += 1;
              winner.matchesWon += 1;
              await winner.save();

              loser.rating = Math.max(0, loser.rating - 12);
              loser.matchesPlayed += 1;
              await loser.save();

              ratingChanges = [
                { userId: winnerId, change: 20 },
                { userId: loserId.toString(), change: -12 }
              ];
            }
          }

          await m.save();
          io.to(matchRoom).emit('matchEnded', {
            reason: 'TIMEOUT',
            winner: winnerId,
            ratingChanges
          });
        }
      }, duration * 1000);

    } catch (err) {
      console.error('Accept challenge error:', err);
    }
  });

  socket.on('runCode', async ({ matchId, userId, code, language }) => {
    try {
      const match = await Match.findById(matchId).populate('question');
      if (!match) return;

      // Only run on non-hidden test cases for "Run"
      const sampleTestCases = match.question.testCases.filter(tc => !tc.isHidden);
      const judgment = await executeCode(code, sampleTestCases, language || 'javascript', match.question.functionName);

      socket.emit('runResult', { judgment });
    } catch (err) {
      console.error('Run code error:', err);
    }
  });

  socket.on('submitCode', async ({ matchId, userId, code, language }) => {
    try {
      const match = await Match.findById(matchId).populate('question');
      if (!match || match.status !== 'active') return;

      const playerIndex = match.players.findIndex(p => p.user.toString() === userId.toString());
      if (playerIndex === -1) return;

      // Judge the code
      const judgment = await executeCode(code, match.question.testCases, language || 'javascript', match.question.functionName);

      // Always update the code and execution time for the player
      match.players[playerIndex].code = code;
      match.players[playerIndex].executionTime = judgment.avgTime;

      if (judgment.allPassed) {
        // WINNER FOUND! End match immediately.
        match.players[playerIndex].status = 'finished';
        match.players[playerIndex].score = 100;
        match.status = 'completed';
        match.winner = userId;
        match.endTime = new Date();

        // Update user ratings (Winner +20, Loser -12)
        const winnerId = userId;
        const opponentIndex = match.players.findIndex(p => p.user.toString() !== userId.toString());
        const opponentId = match.players[opponentIndex].user;

        const winnerUser = await User.findById(winnerId);
        const loserUser = await User.findById(opponentId);

        let ratingChanges = [];

        if (winnerUser && loserUser) {
          winnerUser.rating += 20;
          winnerUser.matchesPlayed += 1;
          winnerUser.matchesWon += 1;
          await winnerUser.save();

          loserUser.rating = Math.max(0, loserUser.rating - 12);
          loserUser.matchesPlayed += 1;
          await loserUser.save();

          ratingChanges = [
            { userId: winnerId, change: 20 },
            { userId: opponentId, change: -12 }
          ];

          // --- NEW: Auto-submit to LeetCode for winner ---
          if (winnerUser.settings?.autoSubmitEnabled && winnerUser.settings?.leetcodeSession && match.question.leetcodeSlug) {
            console.log(`Auto-submitting to LeetCode for winner ${winnerUser.username}...`);
            try {
              submitToLeetCode(
                winnerUser.settings.leetcodeSession,
                match.question.leetcodeSlug,
                match.question.leetcodeId,
                language || 'javascript',
                code
              ).catch(err => console.error("Auto-submit background failure:", err.message));
            } catch (err) {
              console.error("Auto-submit initiation failed:", err.message);
            }
          }
        }

        // Save metadata to match
        match.reason = 'SOLVED';
        match.ratingChanges = ratingChanges;

        // Update Winner Stats & Badges
        if (winnerUser) {
          if (!winnerUser.stats) winnerUser.stats = {};
          winnerUser.stats.currentWinStreak = (winnerUser.stats.currentWinStreak || 0) + 1;
          if (winnerUser.stats.currentWinStreak > (winnerUser.stats.highestWinStreak || 0)) {
            winnerUser.stats.highestWinStreak = winnerUser.stats.currentWinStreak;
          }
          if (!winnerUser.stats.fastestSolve || (judgment.avgTime && judgment.avgTime < winnerUser.stats.fastestSolve)) {
            winnerUser.stats.fastestSolve = judgment.avgTime;
          }
          if (judgment.avgTime < 60 && !winnerUser.badges.some(b => b.id === 'speed_demon')) {
            winnerUser.badges.push({ id: 'speed_demon', label: 'Speed Demon' });
          }
          if (winnerUser.stats.currentWinStreak >= 3 && !winnerUser.badges.some(b => b.id === 'unstoppable')) {
            winnerUser.badges.push({ id: 'unstoppable', label: 'Unstoppable' });
          }
          await winnerUser.save();
        }

        // Reset Loser Streak
        if (loserUser) {
          if (!loserUser.stats) loserUser.stats = {};
          loserUser.stats.currentWinStreak = 0;
          await loserUser.save();
        }

        await match.save();

        // Notify both players that the match has ended
        io.to(`match_${matchId}`).emit('matchEnded', {
          winner: winnerId,
          reason: 'SOLVED',
          judgment,
          ratingChanges
        });

      } else {
        // Incorrect submission - Just notify the user and allow them to try again
        // We don't mark status as 'finished' so they can continue
        socket.emit('submissionResult', { judgment });

        // Notify opponent that the user attempted
        const opponentIndex = match.players.findIndex(p => p.user.toString() !== userId.toString());
        const opponentSocketId = match.players[opponentIndex].socketId;
        if (opponentSocketId) {
          io.to(opponentSocketId).emit('opponentSubmitted', { message: 'Opponent has submitted!' });
        }

        await match.save();
      }
    } catch (err) {
      console.error('Submission error:', err);
    }
  });

  // ─────────────────────────────────────────
  // RESIGN — Player voluntarily surrenders
  // Like chess resign: instant loss, full rating penalty
  // ─────────────────────────────────────────
  socket.on('resignMatch', async ({ matchId, userId }) => {
    try {
      const match = await Match.findById(matchId);
      if (!match || match.status !== 'active') return;

      const resigningPlayer = match.players.find(p => p.user.toString() === userId.toString());
      if (!resigningPlayer) return;

      const opponentPlayer = match.players.find(p => p.user.toString() !== userId.toString());

      // Rating changes
      const resignUser = await User.findById(userId);
      if (resignUser) {
        resignUser.rating = Math.max(0, resignUser.rating - 15);
        resignUser.matchesPlayed += 1;
        await resignUser.save();
      }

      if (opponentPlayer) {
        const winnerUser = await User.findById(opponentPlayer.user);
        if (winnerUser) {
          winnerUser.rating += 20;
          winnerUser.matchesPlayed += 1;
          winnerUser.matchesWon += 1;
          await winnerUser.save();
        }
      }

      match.status = 'completed';
      match.winner = opponentPlayer?.user;
      match.endTime = new Date();
      await match.save();

      io.to(`match_${matchId}`).emit('matchEnded', {
        winner: opponentPlayer?.user,
        reason: 'RESIGN',
        resignedBy: userId,
        ratingChanges: [
          { userId: userId.toString(), change: -15 },
          { userId: opponentPlayer?.user?.toString(), change: 20 }
        ]
      });

    } catch (err) {
      console.error('Resign Error:', err);
    }
  });

  // ─────────────────────────────────────────
  // ABORT — Exit before match properly started
  // Chess rule: if < 1 submission made = ABORT (no rating change)
  //             if ≥ 1 submission made = treated as RESIGN (rating penalty)
  // ─────────────────────────────────────────
  socket.on('abortMatch', async ({ matchId, userId }) => {
    try {
      const match = await Match.findById(matchId);
      if (!match || match.status !== 'active') return;

      const player = match.players.find(p => p.user.toString() === userId.toString());
      if (!player) return;

      // Count total submissions across both players
      const totalSubmissions = match.players.reduce((acc, p) => acc + (p.score > 0 ? 1 : 0), 0);
      const isEarlyAbort = totalSubmissions === 0; // No one has submitted yet

      match.status = 'completed';
      match.endTime = new Date();

      if (isEarlyAbort) {
        // TRUE ABORT: Game hadn't really started — no rating change, no winner
        match.winner = null;
        await match.save();

        io.to(`match_${matchId}`).emit('matchEnded', {
          winner: null,
          reason: 'ABORT',
          abortedBy: userId,
          ratingChanges: []
        });
      } else {
        // Game was in progress — treat as resign
        const opponentPlayer = match.players.find(p => p.user.toString() !== userId.toString());

        const abortUser = await User.findById(userId);
        if (abortUser) {
          abortUser.rating = Math.max(0, abortUser.rating - 15);
          abortUser.matchesPlayed += 1;
          await abortUser.save();
        }

        if (opponentPlayer) {
          const winnerUser = await User.findById(opponentPlayer.user);
          if (winnerUser) {
            winnerUser.rating += 20;
            winnerUser.matchesPlayed += 1;
            winnerUser.matchesWon += 1;
            await winnerUser.save();
          }
        }

        match.winner = opponentPlayer?.user;
        await match.save();

        io.to(`match_${matchId}`).emit('matchEnded', {
          winner: opponentPlayer?.user,
          reason: 'RESIGN',
          resignedBy: userId,
          ratingChanges: [
            { userId: userId.toString(), change: -15 },
            { userId: opponentPlayer?.user?.toString(), change: 20 }
          ]
        });
      }

    } catch (err) {
      console.error('Abort Error:', err);
    }
  });

  socket.on('leaveQueue', () => {
    waitingQueue = waitingQueue.filter(p => p.socketId !== socket.id);
    console.log(`User left queue: ${socket.id}`);
  });

  // ─────────────────────────────────────────
  // TIMEOUT — Frontend timer hit 0:00
  // Called by whichever player's timer expires first
  // ─────────────────────────────────────────
  socket.on('timeoutMatch', async ({ matchId, userId }) => {
    try {
      const match = await Match.findById(matchId);
      if (!match || match.status !== 'active') return; // Already ended (e.g. opponent solved it)

      const p1 = match.players[0];
      const p2 = match.players[1];

      // Decide winner by score, then by best execution time
      let winnerId = null;
      if ((p1.score || 0) > (p2.score || 0)) winnerId = p1.user;
      else if ((p2.score || 0) > (p1.score || 0)) winnerId = p2.user;
      else if ((p1.score || 0) === (p2.score || 0) && (p1.score || 0) > 0) {
        winnerId = (p1.executionTime || Infinity) < (p2.executionTime || Infinity) ? p1.user : p2.user;
      }
      // If both 0 score → no winner (draw/timeout)

      let ratingChanges = [];
      if (winnerId) {
        const loserId = match.players.find(p => p.user.toString() !== winnerId.toString())?.user;
        const winner = await User.findById(winnerId);
        const loser = loserId ? await User.findById(loserId) : null;

        if (winner) {
          winner.rating += 20;
          winner.matchesPlayed += 1;
          winner.matchesWon += 1;
          await winner.save();
          ratingChanges.push({ userId: winnerId.toString(), change: 20 });
        }
        if (loser) {
          loser.rating = Math.max(0, loser.rating - 12);
          loser.matchesPlayed += 1;
          await loser.save();
          ratingChanges.push({ userId: loserId.toString(), change: -12 });
        }
      } else {
        // Both timed out with 0 score — update matches played only
        for (const p of match.players) {
          const u = await User.findById(p.user);
          if (u) { u.matchesPlayed += 1; await u.save(); }
        }
      }

      match.status = 'completed';
      match.winner = winnerId || null;
      match.reason = 'TIMEOUT';
      match.ratingChanges = ratingChanges;
      match.endTime = new Date();
      await match.save();

      io.to(`match_${matchId}`).emit('matchEnded', {
        winner: winnerId,
        reason: 'TIMEOUT',
        ratingChanges
      });

    } catch (err) {
      console.error('Timeout match error:', err);
    }
  });

  socket.on('disconnect', async () => {
    console.log('User disconnected:', socket.id);
    waitingQueue = waitingQueue.filter(p => p.socketId !== socket.id);

    try {
      const activeMatch = await Match.findOne({
        status: 'active',
        'players.socketId': socket.id
      });

      if (activeMatch) {
        const userId = socket.data.userId;
        const player = activeMatch.players.find(p => p.user.toString() === userId?.toString());
        const opponentPlayer = activeMatch.players.find(p => p.user.toString() !== userId?.toString());

        // End match immediately — no grace period
        const disconnectedUser = await User.findById(player?.user);
        if (disconnectedUser) {
          disconnectedUser.rating = Math.max(0, disconnectedUser.rating - 15);
          disconnectedUser.matchesPlayed += 1;
          await disconnectedUser.save();
        }

        if (opponentPlayer) {
          const winnerUser = await User.findById(opponentPlayer.user);
          if (winnerUser) {
            winnerUser.rating += 20;
            winnerUser.matchesPlayed += 1;
            winnerUser.matchesWon += 1;
            await winnerUser.save();
          }
        }

        activeMatch.status = 'completed';
        activeMatch.winner = opponentPlayer?.user || null;
        activeMatch.endTime = new Date();
        await activeMatch.save();

        io.to(`match_${activeMatch._id}`).emit('matchEnded', {
          winner: opponentPlayer?.user,
          reason: 'DISCONNECT',
          ratingChanges: [
            { userId: player?.user?.toString(), change: -15 },
            { userId: opponentPlayer?.user?.toString(), change: 20 }
          ]
        });

        console.log(`Match ${activeMatch._id} ended — disconnect by ${userId}`);
      }
    } catch (err) {
      console.error('Disconnect match cleanup error:', err);
    }
  });

  // 📝 IN-MATCH CHAT & EMOTES
  socket.on('matchChat', ({ matchId, userId, username, message, type = 'text' }) => {
    // type can be 'text' or 'emote'
    io.to(`match_${matchId}`).emit('matchMessage', {
      userId,
      username,
      message,
      type,
      timestamp: new Date()
    });
  });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});


