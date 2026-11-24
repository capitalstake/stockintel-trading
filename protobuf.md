# Protobuf guide

Every application WebSocket message contains one serialized `ClientFrame` or `ServerFrame`. Field definitions and enum values live in the downloadable [capri.proto](capri.proto). Use generated bindings instead of reproducing the schema in client code.

## Compile the schema

Install the Protocol Buffers compiler and your language's protobuf runtime and generator. Include `google/protobuf/timestamp.proto`, which the schema imports.

For Python, from the directory containing `capri.proto`:

```sh
pip install protobuf
protoc --proto_path=. --python_out=. capri.proto
```

This standalone input produces `capri_pb2.py`. Generated paths follow the input file's path relative to `--proto_path`, rather than the protobuf package name. Adjust the command to your project's directory layout.

Other languages use the same schema with their language-specific generator. Compilation produces message bindings; transport, authentication, and receive handling are still the client's responsibility. The executable [reference client](https://github.com/capitalstake/stockintel-trading-client) provides a maintained usage example.

## Use the bindings

- Serialize each command into a binary WebSocket message, with a fresh `request_id`.
- Decode all incoming messages as `ServerFrame` and inspect which `oneof` payload is present. Empty order acknowledgements are valid messages.
- Match command results by `request_id`; accept executions even before an order acknowledgement, and keep listening after an order or cancel acknowledgement, since a refusal can follow it as an `Error` on the same `request_id`.
- Match quote/book pushes by market and symbol. All four subscription commands return `SubscriptionResponse`, but each occupies its own response slot.
- Check optional message presence. Quotas are absent during OTP gating, and a quote may have no last trade.
- Handle WebSocket ping/pong control frames through the transport library. There are no application-level protobuf heartbeat messages.
- Tolerate unknown enum values and additive fields when updating client bindings.

The [API reference](api-reference.md) owns OTP, request correlation, delivery, and recovery behavior. Keep complete client implementations in executable projects rather than copying them into these guides.
