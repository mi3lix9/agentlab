-- A run is the agent's alone to move: run_view keeps it as its agent last reported it, a column per fact (pull request,
-- ask, halt and wait were JSON), one row per run, and run_requests keeps what Docket asked of it (a stop that was
-- under way stays one). The issue no longer keeps its current run: it is its newest. openDb runs migrations with
-- foreign keys off, so a run whose issue is missing is kept and reported at the start, never deleted.
CREATE TABLE `run_view` (
	`id` text PRIMARY KEY,
	`issue_id` text NOT NULL,
	`agent` text NOT NULL,
	`companion_id` text DEFAULT '' NOT NULL,
	`attempt` integer NOT NULL,
	`stage` text NOT NULL,
	`detail` text DEFAULT '' NOT NULL,
	`picked` text DEFAULT '' NOT NULL,
	`pr_repo` text DEFAULT '' NOT NULL,
	`pr_number` integer DEFAULT 0 NOT NULL,
	`pr_url` text DEFAULT '' NOT NULL,
	`ask_kind` text DEFAULT '' NOT NULL,
	`ask_text` text DEFAULT '' NOT NULL,
	`ask_ms` integer DEFAULT 0 NOT NULL,
	`halt_state` text DEFAULT '' NOT NULL,
	`halt_why` text DEFAULT '' NOT NULL,
	`halt_ms` integer DEFAULT 0 NOT NULL,
	`wait_kind` text DEFAULT '' NOT NULL,
	`wait_until_ms` integer DEFAULT 0 NOT NULL,
	`wait_ahead` integer DEFAULT 0 NOT NULL,
	`resume_to` text DEFAULT '' NOT NULL,
	`stop_cause` text DEFAULT '' NOT NULL,
	`stop_by` text DEFAULT '' NOT NULL,
	`seq` integer DEFAULT 0 NOT NULL,
	`merge_at_ms` integer DEFAULT 0 NOT NULL,
	`dismissed` integer DEFAULT false NOT NULL,
	`started_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	CONSTRAINT `fk_run_view_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT "run_view_stage" CHECK("stage" in ('queued', 'planning', 'plan_ok', 'working', 'pr_open', 'reviewing', 'fixing', 'merge_ok', 'merging', 'merged', 'blocked', 'stopping', 'stopped', 'failed')),
	CONSTRAINT "run_view_ask_kind" CHECK("ask_kind" in ('', 'plan', 'merge', 'start', 'stop', 'question', 'stalled')),
	CONSTRAINT "run_view_halt_state" CHECK("halt_state" in ('', 'requesting', 'confirming', 'halted', 'stuck')),
	CONSTRAINT "run_view_wait_kind" CHECK("wait_kind" in ('', 'usage', 'slot', 'agent')),
	CONSTRAINT "run_view_resume_to" CHECK("resume_to" in ('', 'plan', 'work', 'review')),
	CONSTRAINT "run_view_stop_cause" CHECK("stop_cause" in ('', 'person', 'docket', 'limit', 'failed', 'agentlab'))
);
--> statement-breakpoint
INSERT INTO `run_view` (`id`, `issue_id`, `agent`, `companion_id`, `attempt`, `stage`, `detail`, `picked`, `pr_repo`, `pr_number`, `pr_url`, `ask_kind`, `ask_text`, `ask_ms`, `halt_state`, `halt_why`, `halt_ms`, `wait_kind`, `wait_until_ms`, `wait_ahead`, `resume_to`, `seq`, `merge_at_ms`, `dismissed`, `started_ms`, `updated_ms`)
SELECT `id`, `issue`, `agent`, `companion`, `attempt`, `stage`, `detail`, `picked`,
	coalesce(json_extract(`pr`, '$.repo'), ''),
	coalesce(json_extract(`pr`, '$.number'), 0),
	coalesce(json_extract(`pr`, '$.url'), ''),
	coalesce(json_extract(`ask`, '$.kind'), ''),
	coalesce(json_extract(`ask`, '$.text'), ''),
	coalesce(json_extract(`ask`, '$.at'), 0),
	CASE json_extract(`halt`, '$.state') WHEN 'halting' THEN 'requesting' ELSE coalesce(json_extract(`halt`, '$.state'), '') END,
	coalesce(json_extract(`halt`, '$.why'), ''),
	coalesce(json_extract(`halt`, '$.at'), 0),
	coalesce(json_extract(`wait`, '$.why'), ''),
	coalesce(json_extract(`wait`, '$.until'), 0),
	coalesce(json_extract(`wait`, '$.ahead'), 0),
	CASE `resumable` WHEN 'approved' THEN 'work' WHEN 'plan' THEN 'plan' WHEN 'review' THEN 'review' ELSE '' END,
	`seq`, `mergeAt`, `dismissed`, `started`, `updated`
FROM `runs`;
--> statement-breakpoint
CREATE INDEX `run_view_issue` ON `run_view` (`issue_id`,`started_ms`);
--> statement-breakpoint
CREATE INDEX `run_view_agent` ON `run_view` (`agent`,`stage`);
--> statement-breakpoint
CREATE TABLE `run_requests` (
	`id` text PRIMARY KEY,
	`run_id` text NOT NULL,
	`kind` text NOT NULL,
	`cause` text NOT NULL,
	`by` text NOT NULL,
	`payload` text NOT NULL,
	`state` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`created_ms` integer NOT NULL,
	`sent_ms` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_run_requests_run_id_run_view_id_fk` FOREIGN KEY (`run_id`) REFERENCES `run_view`(`id`) ON DELETE CASCADE,
	CONSTRAINT "run_requests_kind" CHECK("kind" in ('start', 'stop', 'decide', 'resume', 'steer')),
	CONSTRAINT "run_requests_cause" CHECK("cause" in ('person', 'board', 'unassigned', 'archived')),
	CONSTRAINT "run_requests_state" CHECK("state" in ('queued', 'sent', 'refused', 'done'))
);
--> statement-breakpoint
CREATE INDEX `run_requests_open` ON `run_requests` (`run_id`,`state`);
--> statement-breakpoint
INSERT INTO `run_requests` (`id`, `run_id`, `kind`, `cause`, `by`, `payload`, `state`, `why`, `created_ms`, `sent_ms`)
SELECT 'stop-' || `id`, `id`, 'stop', 'person', '', '{}',
	CASE WHEN `halt_state` = 'stuck' AND `halt_why` LIKE 'the stop did not reach%' THEN 'refused' ELSE 'sent' END,
	CASE WHEN `halt_state` = 'stuck' AND `halt_why` LIKE 'the stop did not reach%' THEN `halt_why` ELSE '' END,
	`updated_ms`, `updated_ms`
FROM `run_view` WHERE `stage` = 'stopping';
--> statement-breakpoint
DROP TABLE `runs`;
--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `run`;
