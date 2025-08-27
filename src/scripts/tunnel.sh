#!/bin/bash

PORT=${PORT:-3000}

echo "Starting ngrok tunnel on port $PORT..."
ngrok http --url=brave-marmot-mistakenly.ngrok-free.app $PORT