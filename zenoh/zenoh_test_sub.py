import zenoh

def listener(sample):
    print(f"Received: {sample.payload.to_string()} on {sample.key_expr}")

with zenoh.open(zenoh.Config()) as session:
    sub = session.declare_subscriber("test/hello", listener)
    print("Listening on 'test/hello'... (Ctrl+C to stop)")
    input()