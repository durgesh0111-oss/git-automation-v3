import simpleGit from 'simple-git';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { loadUserInfo, getCurrentUser } from '../auth/github-auth.js';

const git = simpleGit();

// Helper function to get token path (same as in github-auth.js)
const getTokenPath = (username = 'default') => {
    const homeDir = os.homedir();
    const configDir = path.join(homeDir, '.gh-auto');
    return path.join(configDir, `token-${username}`);
};

// Helper function to load token for current user
function loadUserToken(username) {
    const tokenPath = getTokenPath(username);
    if (fs.existsSync(tokenPath)) {
        return fs.readFileSync(tokenPath, 'utf8').trim();
    }
    return null;
}

async function ensureGitignore() {
    const gitignoreContent = `# Environment variables
.env
.env.local
.env.development.local
.env.test.local
.env.production.local

# Authentication tokens
.gh-auto-token
.gh-auto/

# Dependencies
node_modules/

# Logs
*.log
npm-debug.log*
yarn-debug.log*
yarn-error.log*

# Runtime data
pids
*.pid
*.seed
*.pid.lock

# Coverage directory used by tools like istanbul
coverage/

# Build outputs
dist/
build/

# OS generated files
.DS_Store
.DS_Store?
._*
.Spotlight-V100
.Trashes
ehthumbs.db
Thumbs.db

# IDE
.vscode/
.idea/
`;

    fs.writeFileSync('.gitignore', gitignoreContent);
    console.log('✅ Created comprehensive .gitignore');
}

// Configure git with current user's credentials (for existing repositories)
async function configureGitUser() {
    const currentUsername = getCurrentUser();
    const userInfo = loadUserInfo(currentUsername);

    if (!userInfo) {
        throw new Error('No authenticated user found. Please run: gh-auto auth');
    }

    try {
        // Configure git with the authenticated user's info
        await git.addConfig('user.name', userInfo.name);
        await git.addConfig('user.email', userInfo.email || `${userInfo.username}@users.noreply.github.com`);

        console.log(`🔧 Git configured for: ${userInfo.name} (${userInfo.email || userInfo.username + '@users.noreply.github.com'})`);

        return userInfo;
    } catch (error) {
        console.log(`⚠️  Could not configure git globally: ${error.message}`);
        console.log('💡 This is normal - using repository-specific configuration');
        return userInfo;
    }
}

// Create authenticated repository URL
function createAuthenticatedUrl(repoUrl, token) {
    try {
        const url = new URL(repoUrl);
        // Create authenticated URL: https://token@github.com/user/repo.git
        url.username = token;
        url.password = ''; // GitHub uses token as username, password can be empty
        return url.toString();
    } catch (error) {
        console.error('❌ Failed to create authenticated URL:', error.message);
        throw error;
    }
}

async function completelyResetGitRepository() {
    console.log('🔄 Completely resetting Git repository...');

    try {
        // Step 1: Configure git user first
        const userInfo = await configureGitUser();

        // Step 2: Remove existing .git directory completely
        const gitDir = path.join(process.cwd(), '.git');
        if (fs.existsSync(gitDir)) {
            console.log('Removing existing .git directory...');
            fs.rmSync(gitDir, { recursive: true, force: true });
        }

        // Step 3: Initialize fresh repository
        console.log('Initializing fresh Git repository...');
        await git.init();
        await git.checkoutLocalBranch('main');

        // Step 4: Create proper .gitignore FIRST
        await ensureGitignore();

        // Step 5: Verify .env is not going to be added
        const envExists = fs.existsSync('.env');
        if (envExists) {
            console.log('⚠️  .env file exists - ensuring it\'s ignored');

            // Test if .env would be ignored
            try {
                const checkIgnored = await git.raw(['check-ignore', '.env']);
                console.log('✅ .env is properly ignored');
            } catch (err) {
                console.log('❌ .env is NOT being ignored! Adding to .gitignore...');
                fs.appendFileSync('.gitignore', '\n.env\n');
            }
        }

        // Step 6: Stage files (should exclude .env automatically)
        console.log('Staging files...');
        await git.add('.');

        // Step 7: Double-check what's staged
        const status = await git.status();
        console.log('📋 Files staged for commit:');
        status.staged.forEach(file => console.log(`  ✓ ${file}`));

        // Step 8: Verify no sensitive files are staged
        const sensitiveFiles = ['.env', '.gh-auto-token', '.gh-auto'];
        const stagedSensitiveFiles = status.staged.filter(file =>
            sensitiveFiles.some(sensitive => file.includes(sensitive))
        );

        if (stagedSensitiveFiles.length > 0) {
            console.log('❌ CRITICAL: Sensitive files found in staging:');
            stagedSensitiveFiles.forEach(file => console.log(`  🚨 ${file}`));
            throw new Error('Sensitive files detected in staging area. Aborting.');
        }

        // Step 9: Create initial commit
        console.log('Creating initial commit...');
        await git.commit('Initial commit - clean repository');

        // Step 10: Verify commit doesn't contain sensitive files
        const committedFiles = await git.raw(['ls-tree', '-r', '--name-only', 'HEAD']);
        const committedSensitive = committedFiles.split('\n').filter(file =>
            sensitiveFiles.some(sensitive => file.includes(sensitive))
        );

        if (committedSensitive.length > 0) {
            console.log('❌ CRITICAL: Sensitive files found in commit:');
            committedSensitive.forEach(file => console.log(`  🚨 ${file}`));
            throw new Error('Sensitive files committed. Repository reset required.');
        }

        console.log('✅ Fresh repository created successfully without sensitive files');
        return { success: true, userInfo };

    } catch (error) {
        console.error('❌ Repository reset failed:', error.message);
        return { success: false, error: error.message };
    }
}

async function safePushToGitHub(repoUrl) {
    console.log('🚀 Safely pushing to GitHub...');

    try {
        const currentUsername = getCurrentUser();
        const userInfo = loadUserInfo(currentUsername);

        // FIXED: Load token separately
        const token = loadUserToken(currentUsername) || process.env.GITHUB_TOKEN;

        if (!userInfo) {
            throw new Error('No authenticated user found. Please run: gh-auto auth');
        }

        if (!token) {
            throw new Error('No authentication token found. Please re-authenticate with: gh-auto auth --force');
        }

        // Create authenticated URL
        const authenticatedUrl = createAuthenticatedUrl(repoUrl, token);

        // Add remote with authentication
        const remotes = await git.getRemotes(true);
        const originExists = remotes.find(r => r.name === 'origin');

        if (originExists) {
            await git.removeRemote('origin');
        }

        console.log(`🔗 Adding remote for ${userInfo.username}...`);
        await git.addRemote('origin', authenticatedUrl);

        // Final safety check before push
        const currentCommitFiles = await git.raw(['ls-tree', '-r', '--name-only', 'HEAD']);

        console.log('📋 Files in current commit:');
        currentCommitFiles.split('\n').filter(f => f.trim()).forEach(file => {
            console.log(`  📄 ${file}`);
        });

        // Absolute final check
        const sensitiveFiles = ['.env', '.gh-auto-token', '.gh-auto'];
        const sensitiveInCommit = sensitiveFiles.some(sensitive =>
            currentCommitFiles.includes(sensitive)
        );

        if (sensitiveInCommit) {
            throw new Error('🚨 ABORT: Sensitive files detected in commit. Manual cleanup required.');
        }

        // Push to GitHub with authentication
        console.log(`🚀 Pushing as ${userInfo.name} (@${userInfo.username})...`);
        await git.push(['-u', 'origin', 'main']);

        console.log('✅ Successfully pushed clean repository to GitHub!');
        return true;

    } catch (error) {
        console.error('❌ Push failed:', error.message);

        // Enhanced error messages for common issues
        if (error.message.includes('Permission denied')) {
            console.log('\n🔧 Permission denied solutions:');
            console.log('1. Re-authenticate: gh-auto auth --force');
            console.log('2. Check if you own this repository');
            console.log('3. Verify token permissions (needs "repo" scope)');
            console.log('4. Switch to correct account: gh-auto users');
        } else if (error.message.includes('403')) {
            console.log('\n🔧 Access denied solutions:');
            console.log('1. Token may be expired - re-authenticate: gh-auto auth --force');
            console.log('2. Repository name may already exist');
            console.log('3. Check repository permissions');
        }

        return false;
    }
}

async function initialPush(repoUrl) {
    console.log('🔧 Starting safe repository initialization...');

    try {
        // Step 1: Completely reset Git repository and configure user
        const resetResult = await completelyResetGitRepository();
        if (!resetResult.success) {
            throw new Error(`Failed to reset repository: ${resetResult.error}`);
        }

        // Step 2: Safely push to GitHub with authentication
        const pushSuccess = await safePushToGitHub(repoUrl);
        if (!pushSuccess) {
            throw new Error('Failed to push to GitHub');
        }

        console.log('🎉 Repository successfully created and pushed without sensitive files!');

    } catch (error) {
        console.error('💥 Initial push failed:', error.message);
        console.log('\n🔧 Manual recovery steps:');
        console.log('1. Check your authentication: gh-auto whoami');
        console.log('2. Re-authenticate if needed: gh-auto auth --force');
        console.log('3. Ensure you own the repository or have write access');
        console.log('4. Check git configuration: git config --list');
        throw error;
    }
}

async function fetchAndPushChanges(commitMessage) {
    console.log('📤 Pushing changes safely...');

    try {
        // Configure git user for current session
        await configureGitUser();

        const currentUsername = getCurrentUser();
        const userInfo = loadUserInfo(currentUsername);

        // FIXED: Load token separately
        const token = loadUserToken(currentUsername) || process.env.GITHUB_TOKEN;

        if (!userInfo) {
            throw new Error('No authenticated user found. Please run: gh-auto auth');
        }

        if (!token) {
            throw new Error('No authentication token found. Please re-authenticate with: gh-auto auth --force');
        }

        await git.fetch();

        // Ensure .env and sensitive files are still ignored
        const status = await git.status();
        await git.add('.');

        // Safety check before commit
        const newStatus = await git.status();
        const sensitiveFiles = ['.env', '.gh-auto-token', '.gh-auto'];
        const stagedSensitiveFiles = newStatus.staged.filter(file =>
            sensitiveFiles.some(sensitive => file.includes(sensitive))
        );

        if (stagedSensitiveFiles.length > 0) {
            console.log('❌ Sensitive files detected in staging. Removing...');
            for (const file of stagedSensitiveFiles) {
                await git.reset([file]);
            }
        }

        console.log(`📝 Committing as: ${userInfo.name} (@${userInfo.username})`);
        console.log(`💬 Commit message: "${commitMessage}"`);

        try {
            await git.commit(commitMessage);
        } catch (commitError) {
            if (commitError.message.includes('nothing to commit')) {
                console.log('💡 No new changes to commit.');
                return;
            }
            throw commitError;
        }

        // Update remote URL with current user's token for push
        const remotes = await git.getRemotes(true);
        const origin = remotes.find(r => r.name === 'origin');

        if (origin && origin.refs && origin.refs.fetch) {
            const repoUrl = origin.refs.fetch;
            const authenticatedUrl = createAuthenticatedUrl(repoUrl, token);

            await git.removeRemote('origin');
            await git.addRemote('origin', authenticatedUrl);
        }

        console.log('🚀 Pushing to GitHub...');
        await git.push();
        console.log('✅ Changes successfully pushed!');

    } catch (error) {
        console.error('❌ Push failed:', error.message);

        if (error.message.includes('Permission to') && error.message.includes('denied')) {
            console.log('\n🔐 Permission denied - possible causes:');
            console.log('   1. You don\'t have write access to this repository');
            console.log('   2. You\'re pushing to someone else\'s repository');
            console.log('   3. Your authentication token is for a different user');

            const currentUser = loadUserInfo();
            if (currentUser) {
                console.log(`   4. Current user: ${currentUser.username}`);
                console.log('   💡 Switch users with: gh-auto switch <username>');
            }

            console.log('\n🔧 Solutions:');
            console.log('   - Make sure you own this repository');
            console.log('   - Or switch to the correct GitHub account: gh-auto users');
            console.log('   - Or re-authenticate: gh-auto auth --force');
            console.log('   - Or fork the repository first');
        } else if (error.message.includes('authentication')) {
            console.log('💡 Authentication expired. Re-authenticate with: gh-auto auth --force');
        } else if (error.message.includes('403')) {
            console.log('💡 Token may be expired or lack permissions. Re-authenticate with: gh-auto auth --force');
        }

        throw error;
    }
}

export { initialPush, fetchAndPushChanges };