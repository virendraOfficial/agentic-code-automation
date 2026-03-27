const path = require('path');
const config = require('./config');
const state = require('./state-manager');
const clickup = require('./clickup');
const telegram = require('./telegram');
const { withRetry } = require('./retry');

// Extract taskId from branch name — multi-pattern matching:
//   feature/CU-12345-slug  →  CU-12345
//   agent/taskId/anything   →  taskId
//   task_12345 / task-12345 →  12345
//   agent/<clickupId>/...   →  clickupId (e.g. 86d2bktqc)
//   fix/taskId/... feat/taskId/... feature/taskId/...
function extractTaskId(branchName) {
  if (!branchName) return null;

  const patterns = [
    /CU-(\w+)/i,                                    // feature/CU-12345-slug
    /^agent\/([^/]+)\//,                             // agent/taskId/anything
    /task[_-](\w+)/i,                                // task_12345 or task-12345
    /^(?:fix|feat|feature)\/([a-z0-9]{6,})\//i,     // fix/86d2bktqc/slug (ClickUp IDs are 6+ alphanum)
  ];

  for (const pattern of patterns) {
    const match = branchName.match(pattern);
    if (match) return match[1];
  }

  return null;
}

function registerGitHubRoutes(app) {
  app.post('/webhook/github', async (req, res) => {
    const event = req.headers['x-github-event'];
    const payload = req.body;

    // GitHub sends a ping on webhook creation
    if (event === 'ping') {
      console.log('[github] Ping received');
      return res.status(200).json({ success: true, event: 'ping' });
    }

    try {
      // --- pull_request events ---
      if (event === 'pull_request') {
        const action = payload.action;
        const pr = payload.pull_request;
        const repo = payload.repository?.full_name || 'unknown';
        const branch = pr?.head?.ref;
        const taskId = extractTaskId(branch);
        const prUrl = pr?.html_url;
        const prTitle = pr?.title;
        const merged = pr?.merged;

        console.log(`[github] PR ${action}: ${prTitle} (${repo}) branch=${branch} taskId=${taskId}`);

        if (!taskId) {
          return res.status(200).json({ skipped: true, reason: 'no taskId in branch name' });
        }

        if (action === 'closed' && merged) {
          // PR merged
          console.log(`[github] PR merged: ${prUrl}`);

          // Update state
          state.updateTaskState(taskId, {
            status: 'pr_merged',
            mergedAt: new Date().toISOString(),
            mergedPr: prUrl,
          });

          // Post ClickUp comment
          await withRetry(
            () => clickup.addComment(taskId, `PR merged: ${prUrl}\nRepo: ${repo}\nBranch: ${branch}`),
            { label: `clickup.comment(merge ${taskId})` }
          ).catch(err => console.error(`[github] ClickUp comment failed: ${err.message}`));

          // Telegram notification
          await withRetry(
            () => telegram.sendMessage(`PR merged: ${prTitle}\nRepo: ${repo}\n${prUrl}`),
            { label: `telegram.notify(merge)` }
          ).catch(err => console.error(`[github] Telegram notify failed: ${err.message}`));

        } else if (action === 'closed' && !merged) {
          // PR closed without merge
          console.log(`[github] PR closed without merge: ${prUrl}`);

          state.updateTaskState(taskId, {
            prClosedWithoutMerge: prUrl,
            closedAt: new Date().toISOString(),
          });

          await withRetry(
            () => telegram.sendMessage(`PR closed WITHOUT merge: ${prTitle}\nRepo: ${repo}\n${prUrl}`),
            { label: `telegram.notify(pr-closed)` }
          ).catch(err => console.error(`[github] Telegram notify failed: ${err.message}`));

        } else if (action === 'opened') {
          console.log(`[github] PR opened: ${prUrl}`);

          await withRetry(
            () => telegram.sendMessage(`PR opened: ${prTitle}\nRepo: ${repo}\n${prUrl}`),
            { label: `telegram.notify(pr-opened)` }
          ).catch(err => console.error(`[github] Telegram notify failed: ${err.message}`));
        }
      }

      // --- pull_request_review events ---
      if (event === 'pull_request_review') {
        const action = payload.action;
        const review = payload.review;
        const pr = payload.pull_request;
        const repo = payload.repository?.full_name || 'unknown';
        const branch = pr?.head?.ref;
        const taskId = extractTaskId(branch);
        const reviewer = review?.user?.login || 'unknown';
        const reviewState = review?.state; // approved, changes_requested, commented

        console.log(`[github] Review ${action}: ${reviewState} by ${reviewer} on ${pr?.title} taskId=${taskId}`);

        if (!taskId) {
          return res.status(200).json({ skipped: true, reason: 'no taskId in branch name' });
        }

        if (action === 'submitted') {
          const stateLabel = reviewState === 'approved' ? 'APPROVED'
            : reviewState === 'changes_requested' ? 'CHANGES REQUESTED'
            : reviewState;

          await withRetry(
            () => telegram.sendMessage(
              `PR Review: ${stateLabel}\nBy: ${reviewer}\nPR: ${pr?.title}\nRepo: ${repo}\n${pr?.html_url}`
            ),
            { label: `telegram.notify(review)` }
          ).catch(err => console.error(`[github] Telegram notify failed: ${err.message}`));
        }
      }

      // --- pull_request_review_comment events ---
      if (event === 'pull_request_review_comment') {
        const comment = payload.comment;
        const pr = payload.pull_request;
        const repo = payload.repository?.full_name || 'unknown';
        const branch = pr?.head?.ref;
        const taskId = extractTaskId(branch);
        const reviewer = comment?.user?.login || 'unknown';
        const commentBody = comment?.body || '';
        const commentUrl = comment?.html_url || '';

        console.log(`[github] Review comment by ${reviewer} on ${pr?.title} taskId=${taskId}`);

        if (taskId) {
          // Queue as instruction for the team-lead
          const fs = require('fs');
          const instructionsDir = path.join(config.paths.taskQueue, 'instructions', taskId);
          if (!fs.existsSync(instructionsDir)) fs.mkdirSync(instructionsDir, { recursive: true });
          const instrFile = path.join(instructionsDir, `review-${Date.now()}.json`);
          fs.writeFileSync(instrFile, JSON.stringify({
            value: `Review comment from ${reviewer}: ${commentBody}\n${commentUrl}`,
            source: 'github_review_comment',
            reviewer,
            timestamp: new Date().toISOString(),
            read: false,
          }, null, 2));

          // Notify via Telegram
          await withRetry(
            () => telegram.sendMessage(
              `💬 Review comment by ${reviewer}\nPR: ${pr?.title}\n${commentBody.substring(0, 200)}${commentBody.length > 200 ? '...' : ''}\n${commentUrl}`
            ),
            { label: `telegram.notify(review-comment)` }
          ).catch(err => console.error(`[github] Telegram notify failed: ${err.message}`));

          // Append to pattern library if the PR review state is changes_requested
          const prReviewState = pr?.requested_reviewers ? 'changes_requested' : null;
          if (prReviewState === 'changes_requested' || commentBody.toLowerCase().includes('changes requested')) {
            const patternLibPath = path.join(process.env.HOME, '.claude/plugins/skills/team-lead/pattern-library.md');
            try {
              const entry = `\n\n### Review Comment — ${new Date().toISOString()}\n- **Reviewer:** ${reviewer}\n- **Repo:** ${repo}\n- **Comment:** ${commentBody.substring(0, 500)}\n`;
              fs.appendFileSync(patternLibPath, entry);
              console.log(`[github] Appended review comment to pattern library`);
            } catch (e) {
              console.log(`[github] Could not append to pattern library: ${e.message}`);
            }
          }
        }
      }

      res.status(200).json({ success: true });
    } catch (error) {
      console.error(`[github] Error processing ${event}:`, error.message);
      res.status(200).json({ success: false, error: error.message });
    }
  });
}

module.exports = { registerGitHubRoutes, extractTaskId };
