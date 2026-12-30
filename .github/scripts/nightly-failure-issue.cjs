"use strict"

// Opens a GitHub issue when the nightly run of the disposable integration suites fails, or
// comments on the one already open. Uses only the run's own GITHUB_TOKEN. The repository is
// public: the text holds job and step names and links, never log output.

const TITLE = "Nightly browser and database tests are failing"
const MARKER = "<!-- nightly-integration-failure -->"
const AUTHOR = "github-actions[bot]"

function describe({ jobs, runUrl, sha, repoUrl }) {
  const failed = jobs.filter((job) => job.status === "completed" && !["success", "skipped", "neutral"].includes(job.conclusion))
  const lines = failed.map((job) => {
    const step = (job.steps || []).find((item) => item.conclusion === "failure")
    return `- [${job.name}](${job.html_url}): ${job.conclusion}${step ? ` at "${step.name}"` : ""}`
  })
  return [
    `The nightly run failed on main at [${sha.slice(0, 8)}](${repoUrl}/commit/${sha}): [open the run](${runUrl}).`,
    "",
    ...(lines.length ? lines : ["- No failed job was listed; open the run for details."]),
  ].join("\n")
}

async function run({ github, context, core }) {
  const { owner, repo } = context.repo
  const repoUrl = `${context.serverUrl}/${owner}/${repo}`
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    owner, repo, run_id: context.runId, filter: "latest", per_page: 100,
  })
  const report = describe({ jobs, sha: context.sha, repoUrl, runUrl: `${repoUrl}/actions/runs/${context.runId}` })

  const open = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: "open", creator: AUTHOR, per_page: 100 })
  const existing = open.find((issue) => !issue.pull_request && issue.body?.includes(MARKER))
  if (existing) {
    await github.rest.issues.createComment({ owner, repo, issue_number: existing.number, body: report })
    core.info(`Commented on ${existing.html_url}`)
    return
  }
  const { data: created } = await github.rest.issues.create({
    owner,
    repo,
    title: TITLE,
    body: `${report}\n\nLater failing nights are added as comments. Close this issue once the nightly run passes; the next failure opens a new one.\n\n${MARKER}`,
    // Assigning the owner sends them a notification.
    assignees: [owner],
  })
  core.info(`Opened ${created.html_url}`)
}

module.exports = { run, describe, TITLE, MARKER }
