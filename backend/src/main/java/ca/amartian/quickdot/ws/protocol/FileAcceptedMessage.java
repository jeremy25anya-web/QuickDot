package ca.amartian.quickdot.ws.protocol;

/** Sent to the uploader once the server has accepted a {@code file-start}; chunks may follow. */
public record FileAcceptedMessage(String type, String transferId) {
    public static FileAcceptedMessage of(String transferId) {
        return new FileAcceptedMessage("file-accepted", transferId);
    }
}
