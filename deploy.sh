#!/bin/bash
# Deploy AgentOS MCP Server to Hostinger KVM 2
# Usage: bash deploy.sh

SERVER="root@187.124.164.168"
REMOTE_DIR="/opt/mcp-server"

echo "🚀 Deploying AgentOS MCP Server..."

# Copy files to server
scp server.js package.json "$SERVER:$REMOTE_DIR/"

# Install deps and restart via PM2
ssh "$SERVER" << 'EOF'
cd /opt/mcp-server

# Install/update dependencies
npm install --production

# Generate API key if .env doesn't exist
if [ ! -f .env ]; then
  API_KEY=$(openssl rand -hex 32)
  echo "PORT=3000" > .env
  echo "MCP_API_KEY=$API_KEY" >> .env
  echo "DATA_DIR=/opt/mcp-server/data" >> .env
  echo "✅ Generated .env with API key: $API_KEY"
  echo "⚠️  SAVE THIS KEY — you need it for Claude Code config"
fi

# Start or restart with PM2
pm2 delete mcp-server 2>/dev/null
pm2 start server.js --name mcp-server --node-args="--experimental-vm-modules"
pm2 save

echo ""
echo "✅ MCP Server deployed!"
echo "   Health: http://187.124.164.168:3000/health"
pm2 status
EOF

echo "🎉 Deploy complete!"
