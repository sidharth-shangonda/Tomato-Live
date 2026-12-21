\set ON_ERROR_STOP on
\getenv runtime_password APP_PASSWORD
CREATE ROLE tomato LOGIN PASSWORD :'runtime_password';
-- The API and worker have data access. Only the one-shot migrator owns the live schema.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
 GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO tomato;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
 GRANT USAGE, SELECT ON SEQUENCES TO tomato;
CREATE DATABASE tomato_test OWNER tomato;
CREATE DATABASE tomato_bench OWNER tomato;
\connect tomato_test
CREATE EXTENSION IF NOT EXISTS postgis;
\connect tomato_bench
CREATE EXTENSION IF NOT EXISTS postgis;
