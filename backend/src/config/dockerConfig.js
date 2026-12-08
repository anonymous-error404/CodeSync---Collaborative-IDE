import 'dotenv/config';

/** Docker image to use per language (overridable via .env) */
export const DOCKER_IMAGES = {
  node:   process.env.DOCKER_IMAGE_NODE   || 'node:22-alpine',
  python: process.env.DOCKER_IMAGE_PYTHON || 'python:3.12-alpine',
  java:   process.env.DOCKER_IMAGE_JAVA   || 'eclipse-temurin:21-jdk-alpine',
};

/** Optional unified multi-runtime sandbox image (used for terminal commands when built) */
export const DOCKER_SANDBOX_IMAGE = process.env.DOCKER_SANDBOX_IMAGE || 'codesync-sandbox:latest';

/** Resource & security limits (overridable via .env) */
export const DOCKER_MEMORY_LIMIT = process.env.DOCKER_MEMORY_LIMIT || '512m';
export const DOCKER_MEMORY_SWAP   = process.env.DOCKER_MEMORY_SWAP  || '512m';
export const DOCKER_CPU_LIMIT    = process.env.DOCKER_CPU_LIMIT    || '1.0';
export const DOCKER_PIDS_LIMIT   = process.env.DOCKER_PIDS_LIMIT   || '128';

/** Prefix for container names — used to track and kill by name */
export const CONTAINER_NAME_PREFIX = 'codesync-exec';

