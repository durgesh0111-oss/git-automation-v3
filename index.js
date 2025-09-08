#!/usr/bin/env node

import { program } from 'commander';
import { Octokit } from 'octokit';
import { authenticateUserWithGitHub, checkAuthStatus, switchUser, listSavedUsers, loadUserInfo, getCurrentUser } from './auth/github-auth.js';
import { initialPush, fetchAndPushChanges } from './git-actions/git-commander.js';
import fs from 'fs';
import path from 'path';
import os from 'os';

program.version('1.0.0').description('A multi-user CLI tool for GitHub automation.');

// Helper to display current user
function showCurrentUser() {
    const currentUsername = getCurrentUser();
    const userInfo = loadUserInfo(currentUsername);

    if (userInfo) {
        console.log(`👤 Current user: ${userInfo.name} (@${userInfo.username})`);
    } else {
        console.log("💡 No user authenticated. You'll be prompted to sign in.");
    }
}

// Show welcome message
console.log("🚀 gh-auto CLI started");
showCurrentUser();

// Authentication command
program
    .command('auth')
    .description('🔐 Authenticate with GitHub')
    .option('-f, --force', 'Force re-authentication')
    .action(async (options) => {
        try {
            await authenticateUserWithGitHub(options.force);
            console.log('\n✅ Authentication successful!');
        } catch (error) {
            console.error('\n❌ Authentication failed:', error.message);
        }
    });

// Switch user command
program
    .command('switch <username>')
    .description('👥 Switch between authenticated GitHub accounts')
    .action(async (username) => {
        const token = await switchUser(username);
        if (token) {
            console.log('✅ Account switched successfully!');
        }
    });

// List users command
program
    .command('users')
    .description('👥 List all authenticated users')
    .action(() => {
        console.log('👥 Authenticated Users:\n');

        const currentUsername = getCurrentUser();
        const allUsers = listSavedUsers();

        if (allUsers.length === 0) {
            console.log('❌ No authenticated users found');
            console.log('💡 Run: gh-auto auth');
            return;
        }

        allUsers.forEach(user => {
            const isCurrent = user.username === currentUsername;
            const marker = isCurrent ? '👉' : '  ';
            console.log(`${marker} ${user.name} (@${user.username})`);
            console.log(`     Email: ${user.email || 'Not provided'}`);
            console.log(`     Last authenticated: ${new Date(user.lastAuth).toLocaleDateString()}`);
            if (isCurrent) {
                console.log(`     Status: 🟢 Current user`);
            }
            console.log();
        });

        console.log('💡 Switch users with: gh-auto switch <username>');
    });

// Enhanced whoami command
program
    .command('whoami')
    .description('👤 Show current authenticated user and status')
    .action(async () => {
        await checkAuthStatus();
    });

// Create repository command with user context
program
    .command('create <repo-name>')
    .description('📁 Creates a new GitHub repository and pushes the current directory')
    .option('-p, --private', 'Create a private repository')
    .option('-d, --description <desc>', 'Repository description')
    .action(async (repoName, options) => {
        console.log(`\n📁 Creating repository: ${repoName}`);

        try {
            const accessToken = await authenticateUserWithGitHub();

            if (!accessToken) {
                console.error('❌ Authentication failed');
                return;
            }

            const octokit = new Octokit({ auth: accessToken });

            // Get current user info for better messaging
            const currentUser = loadUserInfo();
            if (currentUser) {
                console.log(`👤 Creating as: ${currentUser.name} (@${currentUser.username})`);
            }

            const repoDescription = options.description ||
                `Repository created with gh-auto CLI${currentUser ? ` by ${currentUser.name}` : ''}`;

            console.log(`Creating GitHub repository: ${repoName}...`);
            const { data } = await octokit.rest.repos.createForAuthenticatedUser({
                name: repoName,
                description: repoDescription,
                private: options.private || false,
            });

            console.log(`✅ Repository created successfully!`);
            console.log(`🌐 URL: ${data.html_url}`);
            console.log(`🔗 Clone URL: ${data.clone_url}`);

            if (currentUser) {
                console.log(`👤 Owner: ${currentUser.name} (@${currentUser.username})`);
            }

            await initialPush(data.clone_url);
            console.log('\n🎉 Automation complete! Your project is now on GitHub.');
            console.log(`💡 Share your repository: ${data.html_url}`);

        } catch (error) {
            console.error('\n❌ Repository creation failed:', error.message);

            // Enhanced error handling
            if (error.message.includes('name already exists')) {
                console.log('💡 Repository name already exists in your account');
                console.log('   Try a different name or delete the existing repository');
            } else if (error.message.includes('Bad credentials')) {
                console.log('💡 Authentication token is invalid');
                console.log('   Run: gh-auto auth --force');
            } else if (error.message.includes('API rate limit')) {
                console.log('💡 GitHub API rate limit exceeded');
                console.log('   Wait a few minutes and try again');
            } else if (error.message.includes('permission')) {
                console.log('💡 Permission denied - check your token permissions');
                console.log('   Your token needs "repo" scope permissions');
            }
        }
    });

// Enhanced push command with user context
program
    .command('push [commit-message]')
    .description('📤 Pushes recent changes to the linked GitHub repository')
    .action(async (commitMessage) => {
        try {
            const currentUser = loadUserInfo();
            if (currentUser) {
                console.log(`👤 Pushing as: ${currentUser.name} (@${currentUser.username})`);
            }

            const defaultMessage = `Automatic commit on ${new Date().toLocaleString()}`;
            const message = commitMessage || defaultMessage;

            console.log(`📝 Commit message: "${message}"`);
            await fetchAndPushChanges(message);
            console.log('✅ Changes pushed successfully!');

        } catch (error) {
            console.error('\n❌ Failed to push changes:', error.message);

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
                console.log('   - Or switch to the correct GitHub account');
                console.log('   - Or fork the repository first');
            } else if (error.message.includes('authentication')) {
                console.log('💡 Authentication expired. Re-authenticate with: gh-auto auth --force');
            }
        }
    });

// Logout command - enhanced for multi-user
program
    .command('logout [username]')
    .description('🚪 Logout user (current user if no username provided)')
    .action((username) => {
        const targetUser = username || getCurrentUser();
        // Corrected syntax using imported 'os' and 'path'
        const configDir = path.join(os.homedir(), '.gh-auto');

        const tokenPath = path.join(configDir, `token-${targetUser}`);
        const userPath = path.join(configDir, `user-${targetUser}.json`);

        let cleared = false;

        if (fs.existsSync(tokenPath)) {
            fs.unlinkSync(tokenPath);
            console.log(`🗑️  Removed authentication token for ${targetUser}`);
            cleared = true;
        }

        if (fs.existsSync(userPath)) {
            fs.unlinkSync(userPath);
            console.log(`🗑️  Removed user information for ${targetUser}`);
            cleared = true;
        }

        if (cleared) {
            console.log(`✅ ${targetUser} logged out successfully`);

            // If logging out current user, switch to another user if available
            if (targetUser === getCurrentUser()) {
                const remainingUsers = listSavedUsers();
                if (remainingUsers.length > 0) {
                    const nextUser = remainingUsers[0];
                    console.log(`🔄 Switching to ${nextUser.username}`);
                    const currentUserPath = path.join(configDir, 'current-user');
                    fs.writeFileSync(currentUserPath, nextUser.username);
                }
            }
        } else {
            console.log(`💡 No authentication found for ${targetUser}`);
        }
    });


// Enhanced help
program.on('--help', () => {
    console.log('\n📖 Multi-User Examples:');
    console.log('  gh-auto users                          # List all authenticated users');
    console.log('  gh-auto switch johndoe                 # Switch to johndoe\'s account');
    console.log('  gh-auto auth                           # Authenticate new/current user');
    console.log('  gh-auto whoami                         # Show current user status');
    console.log('  gh-auto create my-project              # Create repo with current user');
    console.log('  gh-auto logout johndoe                 # Logout specific user');

    console.log('\n🎯 Multi-User Workflow:');
    console.log('  1. gh-auto auth                        # First user authenticates');
    console.log('  2. gh-auto create project-1            # Create repo as user 1');
    console.log('  3. gh-auto auth                        # Second user authenticates');
    console.log('  4. gh-auto create project-2            # Create repo as user 2');
    console.log('  5. gh-auto switch <first-user>         # Switch back to first user');
    console.log('  6. gh-auto push "updates"              # Push as first user');
});

program.parse(process.argv);