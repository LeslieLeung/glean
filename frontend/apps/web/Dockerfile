# Frontend Dockerfile for Glean Web App

# Build stage
FROM node:26-alpine AS builder

WORKDIR /app

# Match packageManager in package.json. A mismatch makes pnpm download a
# glibc binary that cannot execute on Alpine (ENOEXEC).
RUN npm install -g pnpm@12.16.1

# Copy workspace configuration
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/ packages/
COPY apps/web/ apps/web/
COPY turbo.json ./

# Install dependencies
RUN pnpm install --frozen-lockfile

# Build the web app
RUN pnpm --filter=@glean/web build && chmod -R a+rX /app/apps/web/dist

# Production stage (unprivileged non-root nginx listening on 8080)
FROM nginxinc/nginx-unprivileged:alpine

# Copy built files
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html

# Copy nginx configuration
COPY --chmod=644 apps/web/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 8080

CMD ["nginx", "-g", "daemon off;"]
