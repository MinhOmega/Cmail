CREATE TABLE `oauth_clients` (
	`client_id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`redirect_uris` longtext NOT NULL,
	`token_endpoint_auth_method` varchar(64) NOT NULL DEFAULT 'none',
	`client_secret_hash` longtext,
	`source` varchar(64) NOT NULL,
	`metadata_fetched_at` bigint,
	`created_at` bigint NOT NULL,
	`last_used_at` bigint,
	CONSTRAINT `oauth_clients_client_id` PRIMARY KEY(`client_id`)
);
--> statement-breakpoint
CREATE TABLE `oauth_tokens` (
	`id` varchar(191) NOT NULL,
	`grant_id` varchar(191) NOT NULL,
	`client_id` varchar(191) NOT NULL,
	`type` varchar(64) NOT NULL,
	`token_hash` varchar(191) NOT NULL,
	`code_challenge` longtext,
	`redirect_uri` longtext,
	`resource` longtext NOT NULL,
	`scopes` longtext NOT NULL,
	`expires_at` bigint NOT NULL,
	`used_at` bigint,
	`created_at` bigint NOT NULL,
	CONSTRAINT `oauth_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `oauth_tokens_token_hash_unique` UNIQUE(`token_hash`)
);
--> statement-breakpoint
ALTER TABLE `oauth_tokens` ADD CONSTRAINT `oauth_tokens_grant_id_api_keys_id_fk` FOREIGN KEY (`grant_id`) REFERENCES `api_keys`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `oauth_tokens` ADD CONSTRAINT `oauth_tokens_client_id_oauth_clients_client_id_fk` FOREIGN KEY (`client_id`) REFERENCES `oauth_clients`(`client_id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `oauth_tokens_grant_idx` ON `oauth_tokens` (`grant_id`);--> statement-breakpoint
CREATE INDEX `oauth_tokens_client_idx` ON `oauth_tokens` (`client_id`);--> statement-breakpoint
CREATE INDEX `oauth_tokens_expires_idx` ON `oauth_tokens` (`expires_at`);