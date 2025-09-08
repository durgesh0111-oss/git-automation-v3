import 'dotenv/config';
import open from 'open';
import fetch from 'node-fetch';
import fs from 'fs';
import path from 'path';
import os from 'os';

// Use GitHub CLI's public client ID (no need for users to create their own app)
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || 'Iv1.b507a08c87ecfe98';

// Rate limiting state
let lastAuthAttempt = 0;
const AUTH_COOLDOWN = 60000; // 1 minute cooldown between attempts

// Store tokens per GitHub username to support multiple accounts
const getConfigDir = () => {
    const homeDir = os.homedir();
    const configDir = path.join(homeDir, '.gh-auto');

    if (!fs.existsSync(configDir)) {
        fs.mkdirSync(configDir, { recursive: true });
    }

    return configDir;
};

const getTokenPath = (username = 'default') => {
    return path.join(getConfigDir(), `token-${username}`);
};

const getUserInfoPath = (username = 'default') => {
    return path.join(getConfigDir(), `user-${username}.json`);
};

const getCurrentUserPath = () => {
    return path.join(getConfigDir(), 'current-user');
};

// Rate limiting file to track attempts across sessions
const getRateLimitPath = () => {
    return path.join(getConfigDir(), 'rate-limit.json');
};

// Check and update rate limiting
function checkRateLimit() {
    const rateLimitPath = getRateLimitPath();
    let rateLimitData = { lastAttempt: 0, attemptCount: 0, resetTime: 0 };

    if (fs.existsSync(rateLimitPath)) {
        try {
            rateLimitData = JSON.parse(fs.readFileSync(rateLimitPath, 'utf8'));
        } catch (error) {
            // If file is corrupted, reset
            rateLimitData = { lastAttempt: 0, attemptCount: 0, resetTime: 0 };
        }
    }

    const now = Date.now();
    const timeSinceLastAttempt = now - rateLimitData.lastAttempt;

    // Reset counter if more than 1 hour has passed
    if (timeSinceLastAttempt > 3600000) {
        rateLimitData = { lastAttempt: 0, attemptCount: 0, resetTime: 0 };
    }

    // Check if we're in cooldown
    if (rateLimitData.attemptCount >= 3 && now < rateLimitData.resetTime) {
        const remainingTime = Math.ceil((rateLimitData.resetTime - now) / 1000 / 60);
        return {
            allowed: false,
            remainingTime,
            message: `Rate limit exceeded. Please wait ${remainingTime} minutes before trying again.`
        };
    }

    // Update attempt tracking
    if (timeSinceLastAttempt < AUTH_COOLDOWN) {
        rateLimitData.attemptCount = (rateLimitData.attemptCount || 0) + 1;
    } else {
        rateLimitData.attemptCount = 1;
    }

    rateLimitData.lastAttempt = now;

    // Set reset time if we've hit the limit
    if (rateLimitData.attemptCount >= 3) {
        rateLimitData.resetTime = now + (15 * 60 * 1000); // 15 minutes
    }

    // Save rate limit data
    fs.writeFileSync(rateLimitPath, JSON.stringify(rateLimitData, null, 2));

    return { allowed: true };
}

// Get current active user
function getCurrentUser() {
    const currentUserPath = getCurrentUserPath();
    if (fs.existsSync(currentUserPath)) {
        try {
            return fs.readFileSync(currentUserPath, 'utf8').trim();
        } catch (error) {
            return 'default';
        }
    }
    return 'default';
}

// Set current active user
function setCurrentUser(username) {
    const currentUserPath = getCurrentUserPath();
    fs.writeFileSync(currentUserPath, username);
}

// Get user info from GitHub and validate token
async function fetchAndValidateToken(token) {
    try {
        const response = await fetch('https://api.github.com/user', {
            headers: {
                'Authorization': `token ${token}`,
                'User-Agent': 'gh-auto-cli'
            }
        });

        if (response.ok) {
            const user = await response.json();
            const userInfo = {
                username: user.login,
                name: user.name || user.login,
                email: user.email,
                id: user.id,
                lastAuth: new Date().toISOString(),
                tokenValid: true
            };

            // Save user info with username as key
            fs.writeFileSync(getUserInfoPath(user.login), JSON.stringify(userInfo, null, 2));

            return userInfo;
        } else {
            console.log('❌ Token validation failed:', response.status);
            return null;
        }
    } catch (error) {
        console.log('❌ Error validating token:', error.message);
        return null;
    }
}

// Load saved user info
function loadUserInfo(username = null) {
    const currentUsername = username || getCurrentUser();
    const userInfoPath = getUserInfoPath(currentUsername);

    if (fs.existsSync(userInfoPath)) {
        try {
            return JSON.parse(fs.readFileSync(userInfoPath, 'utf8'));
        } catch (error) {
            return null;
        }
    }
    return null;
}

// List all saved users
function listSavedUsers() {
    const configDir = getConfigDir();
    const users = [];

    try {
        const files = fs.readdirSync(configDir);
        files.forEach(file => {
            if (file.startsWith('user-') && file.endsWith('.json')) {
                const username = file.replace('user-', '').replace('.json', '');
                if (username !== 'default') {
                    const userInfo = loadUserInfo(username);
                    if (userInfo) {
                        users.push(userInfo);
                    }
                }
            }
        });
    } catch (error) {
        // Directory doesn't exist or is empty
    }

    return users;
}

// Switch between different GitHub accounts
async function switchUser(username) {
    const tokenPath = getTokenPath(username);

    if (!fs.existsSync(tokenPath)) {
        console.log(`❌ No saved authentication found for user: ${username}`);
        console.log('💡 Available users:');
        const users = listSavedUsers();
        if (users.length === 0) {
            console.log('   No users found. Authenticate first.');
        } else {
            users.forEach(user => {
                console.log(`   - ${user.username} (${user.name})`);
            });
        }
        return null;
    }

    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    const userInfo = await fetchAndValidateToken(token);

    if (userInfo) {
        setCurrentUser(username);
        console.log(`✅ Switched to user: ${userInfo.name} (@${userInfo.username})`);
        return token;
    } else {
        console.log(`❌ Authentication expired for user: ${username}`);
        console.log('💡 Re-authenticate with: gh-auto auth');
        return null;
    }
}

async function authenticateUserWithGitHub(forceAuth = false, username = null) {
    // If switching to specific user
    if (username && !forceAuth) {
        return await switchUser(username);
    }

    const currentUsername = getCurrentUser();
    const TOKEN_PATH = getTokenPath(currentUsername);

    // ✅ Development mode: check .env (only for developers)
    if (process.env.GITHUB_TOKEN && !forceAuth && process.env.NODE_ENV !== 'production') {
        console.log('🔧 Using GitHub token from .env (development mode)');
        console.log('⚠️  Note: End users should not use .env tokens in production');

        const userInfo = await fetchAndValidateToken(process.env.GITHUB_TOKEN.trim());
        if (userInfo) {
            console.log(`👋 Hello, ${userInfo.name}! (@${userInfo.username})`);
            // In dev mode, save as current user for consistency
            setCurrentUser(userInfo.username);

            // Save the token properly in the user system for future use
            const userTokenPath = getTokenPath(userInfo.username);
            fs.writeFileSync(userTokenPath, process.env.GITHUB_TOKEN.trim(), { mode: 0o600 });
        }
        return process.env.GITHUB_TOKEN.trim();
    }

    // ✅ Check saved token for current user (primary authentication method)
    if (fs.existsSync(TOKEN_PATH) && !forceAuth) {
        const savedToken = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
        if (savedToken) {
            const userInfo = await fetchAndValidateToken(savedToken);
            if (userInfo) {
                console.log('✅ Using saved authentication');
                console.log(`👋 Welcome back, ${userInfo.name}! (@${userInfo.username})`);
                return savedToken;
            } else {
                console.log('⚠️  Saved authentication is invalid, re-authenticating...');
                fs.unlinkSync(TOKEN_PATH);
                // Also remove user info
                const userInfoPath = getUserInfoPath(currentUsername);
                if (fs.existsSync(userInfoPath)) {
                    fs.unlinkSync(userInfoPath);
                }
            }
        }
    }

    // ✅ Check rate limiting before attempting new authentication
    const rateLimitCheck = checkRateLimit();
    if (!rateLimitCheck.allowed) {
        console.log('🚫 Rate limit exceeded');
        console.log(`⏰ ${rateLimitCheck.message}`);
        console.log('\n🔧 Alternative solutions:');
        console.log('1. Wait for the cooldown period');
        console.log('2. For developers: Use a Personal Access Token (PAT):');
        console.log('   - Go to: https://github.com/settings/tokens');
        console.log('   - Generate new token with "repo" and "user:email" scopes');
        console.log('   - Set environment: NODE_ENV=development');
        console.log('   - Create a .env file: GITHUB_TOKEN=your_token_here');
        console.log('   - Run: gh-auto auth');
        console.log('3. Switch to an existing authenticated user: gh-auto users');

        const existingUsers = listSavedUsers();
        if (existingUsers.length > 0) {
            console.log('\n👥 Available authenticated users:');
            existingUsers.forEach(user => {
                console.log(`   - gh-auto switch ${user.username}`);
            });
        }

        throw new Error('Rate limit exceeded. Please try alternative authentication methods.');
    }

    // ✅ New authentication needed
    const existingUsers = listSavedUsers();
    if (existingUsers.length > 0 && !forceAuth) {
        console.log('🔄 Adding new user account...');
        console.log('💡 Existing authenticated accounts:');
        existingUsers.forEach(user => {
            console.log(`   - ${user.username} (${user.name})`);
        });
        console.log('💡 You can switch between accounts later with: gh-auto switch <username>');
    } else {
        console.log('🎉 Welcome to gh-auto CLI!');
        console.log('Let\'s authenticate your GitHub account...\n');
    }

    // Show instructions for adding multiple accounts
    if (existingUsers.length > 0) {
        console.log('📖 Adding additional GitHub account:');
        console.log('   This will add a new account to your authenticated users list.');
        console.log('   You can switch between accounts anytime using: gh-auto switch <username>');
        console.log('');
    }

    console.log('🔄 Initiating GitHub authentication...');
    console.log('💡 This uses GitHub\'s secure device flow - no passwords needed!');

    try {
        // Add delay between requests to be more gentle
        const now = Date.now();
        if (now - lastAuthAttempt < AUTH_COOLDOWN) {
            const waitTime = AUTH_COOLDOWN - (now - lastAuthAttempt);
            console.log(`⏰ Waiting ${Math.ceil(waitTime / 1000)} seconds to avoid rate limits...`);
            await new Promise(resolve => setTimeout(resolve, waitTime));
        }
        lastAuthAttempt = Date.now();

        const response = await fetch('https://github.com/login/device/code', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': 'gh-auto-cli'
            },
            body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, scope: 'repo user:email' }),
        });

        if (!response.ok) {
            const errorData = await response.json();

            if (response.status === 429 || errorData.error === 'rate_limit_exceeded') {
                console.log('\n🚫 GitHub rate limit exceeded');
                console.log('⏰ Please wait 15-60 minutes before trying again');
                console.log('\n🔧 For developers - immediate solution:');
                console.log('1. Set environment: NODE_ENV=development');
                console.log('2. Use Personal Access Token:');
                console.log('   - Visit: https://github.com/settings/tokens');
                console.log('   - Click "Generate new token (classic)"');
                console.log('   - Select scopes: repo, user:email');
                console.log('   - Copy the token');
                console.log('   - Create .env file: GITHUB_TOKEN=your_token_here');
                console.log('   - Run: gh-auto auth');
                console.log('3. Switch to existing user: gh-auto users');

                throw new Error('Rate limit exceeded. Use development mode for immediate access.');
            }

            throw new Error(errorData.error_description || `HTTP Error: ${response.status}`);
        }

        const data = await response.json();
        const { user_code, verification_uri, device_code, interval } = data;

        console.log(`\n🔑 Your verification code: ${user_code}`);
        console.log(`🌐 Please visit: ${verification_uri}`);
        console.log('📋 Instructions:');
        console.log('   1. The browser will open automatically');
        console.log('   2. Enter the verification code above');
        console.log('   3. Sign in to the GitHub account you want to add');
        console.log('   4. Authorize the gh-auto application');
        console.log('⏳ Opening browser...');

        await open(verification_uri);

        return new Promise((resolve, reject) => {
            let currentPollingInterval = Math.max(interval * 1000, 5000); // At least 5 seconds between polls
            let pollAttempts = 0;
            let slowDownCount = 0;
            const maxAttempts = 60; // 5 minutes maximum
            const maxSlowDowns = 10; // Maximum slow downs before giving up

            const poll = async () => {
                pollAttempts++;

                if (pollAttempts > maxAttempts) {
                    reject(new Error('Authentication timeout (5 minutes). Please try again.'));
                    return;
                }

                if (slowDownCount > maxSlowDowns) {
                    console.log('\n🚫 GitHub servers are experiencing heavy load.');
                    console.log('🔧 For immediate access, developers can use:');
                    console.log('   NODE_ENV=development gh-auto auth');
                    console.log('   (with a Personal Access Token in .env file)');
                    reject(new Error('Server overloaded. Try again later or use development mode.'));
                    return;
                }

                try {
                    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Accept': 'application/json',
                            'User-Agent': 'gh-auto-cli'
                        },
                        body: JSON.stringify({
                            client_id: GITHUB_CLIENT_ID,
                            device_code: device_code,
                            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                        }),
                    });

                    const tokenData = await tokenResponse.json();

                    if (tokenResponse.ok && tokenData.access_token) {
                        console.log('\n✅ Authentication successful!');

                        // Get user info and save token under their username
                        const userInfo = await fetchAndValidateToken(tokenData.access_token);
                        if (userInfo) {
                            console.log(`👋 Hello, ${userInfo.name}! (@${userInfo.username})`);
                            console.log(`📧 Account: ${userInfo.email || userInfo.username}`);

                            // Save token with username as key
                            const userTokenPath = getTokenPath(userInfo.username);
                            fs.writeFileSync(userTokenPath, tokenData.access_token, { mode: 0o600 });

                            // Set as current user
                            setCurrentUser(userInfo.username);

                            console.log('🔐 Authentication saved securely');
                            console.log('💡 You can now close the browser tab');

                            // Show multi-user tips
                            const allUsers = listSavedUsers();
                            if (allUsers.length > 1) {
                                console.log('\n👥 Multi-user setup:');
                                console.log('   - View all users: gh-auto users');
                                console.log('   - Switch accounts: gh-auto switch <username>');
                                console.log('   - Current user: gh-auto whoami');
                            }
                        }

                        // Reset rate limiting on success
                        const rateLimitPath = getRateLimitPath();
                        if (fs.existsSync(rateLimitPath)) {
                            fs.unlinkSync(rateLimitPath);
                        }

                        resolve(tokenData.access_token);
                        return;
                    } else if (tokenData.error === 'slow_down') {
                        slowDownCount++;
                        currentPollingInterval = Math.min(currentPollingInterval * 1.5, 30000); // Cap at 30 seconds
                        console.log(`⏰ GitHub rate limiting - slowing down (${slowDownCount}/${maxSlowDowns})...`);
                    } else if (tokenData.error === 'authorization_pending') {
                        // User hasn't authorized yet, continue polling
                        if (pollAttempts % 6 === 0) { // Every ~30 seconds
                            console.log('⏳ Waiting for authorization... (check your browser)');
                        }
                    } else {
                        reject(new Error(tokenData.error_description || 'Authentication failed'));
                        return;
                    }
                } catch (err) {
                    if (pollAttempts > 5) {
                        reject(new Error(`Network error: ${err.message}. Please check your internet connection.`));
                        return;
                    }
                    console.log(`⚠️  Network issue, retrying... (${pollAttempts}/5)`);
                }

                // Schedule next poll
                setTimeout(poll, currentPollingInterval);
            };

            // Start polling
            poll();
        });
    } catch (err) {
        console.error('\nAuthentication failed:', err.message);
        throw err;
    }
}

// Check authentication status with better multi-user info
async function checkAuthStatus() {
    const currentUsername = getCurrentUser();
    const userInfo = loadUserInfo(currentUsername);

    console.log('🔐 Authentication Status\n');

    if (userInfo) {
        console.log('✅ Currently authenticated as:');
        console.log(`   Name: ${userInfo.name}`);
        console.log(`   Username: @${userInfo.username}`);
        console.log(`   Email: ${userInfo.email || 'Not provided'}`);
        console.log(`   Last authenticated: ${new Date(userInfo.lastAuth).toLocaleDateString()}`);

        // Verify token is still valid
        const tokenPath = getTokenPath(userInfo.username);
        if (fs.existsSync(tokenPath)) {
            const token = fs.readFileSync(tokenPath, 'utf8').trim();
            const validatedInfo = await fetchAndValidateToken(token);

            if (validatedInfo) {
                console.log('🟢 Token is valid and active');
            } else {
                console.log('🔴 Token is invalid or expired');
                console.log('💡 Run: gh-auto auth --force');
            }
        }
    } else {
        console.log('❌ Not authenticated');
        console.log('💡 Run: gh-auto auth');
    }

    // Show other available accounts
    const allUsers = listSavedUsers();
    const otherUsers = allUsers.filter(user => user.username !== currentUsername);

    if (otherUsers.length > 0) {
        console.log('\n👥 Other authenticated accounts:');
        otherUsers.forEach(user => {
            console.log(`   - ${user.username} (${user.name})`);
        });
        console.log('\n💡 Switch accounts with: gh-auto switch <username>');
    }
}

export {
    authenticateUserWithGitHub,
    checkAuthStatus,
    switchUser,
    listSavedUsers,
    loadUserInfo,
    getCurrentUser
};