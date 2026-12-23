#!/bin/sh
# Regenerate src/stockintel/_proto/capri_pb2.py from the repo-root capri.proto.
# Needs grpcio-tools (dev only): pip install grpcio-tools
set -e
cd "$(dirname "$0")/.."
python -m grpc_tools.protoc -I../.. --python_out=src/stockintel/_proto ../../capri.proto
