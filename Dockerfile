FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

# System dependencies
RUN apt-get update && apt-get install -y \
    xvfb x11vnc openbox xauth websockify xdg-utils \
    wget gnupg ca-certificates curl \
    fonts-liberation libasound2t64 libatk-bridge2.0-0 libatk1.0-0 \
    libatspi2.0-0 libcups2 libdbus-1-3 libdrm2 libgbm1 libgtk-3-0 \
    libnspr4 libnss3 libxcomposite1 libxdamage1 libxfixes3 \
    libxkbcommon0 libxrandr2 x11-utils \
    && rm -rf /var/lib/apt/lists/*

# Node.js 20
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# Playwright browser deps
RUN npx playwright install-deps chromium

WORKDIR /app

# Install npm deps
COPY package*.json ./
RUN npm install --production

# Install Playwright chromium
RUN npx playwright install chromium

# Copy app
COPY src ./src
COPY public ./public

# Data volume for session files
RUN mkdir -p /data

ENV PORT=8080
ENV SESSION_FILE=/data/session.json
EXPOSE 8080

CMD ["node", "src/index.js"]
