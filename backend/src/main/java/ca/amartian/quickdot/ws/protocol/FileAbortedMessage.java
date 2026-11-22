package ca.amartian.quickdot.ws.protocol;

/** Sent to everyone else when a transfer stops early, so they can drop the partial file. */
public record FileAbortedMessage(String type, String transferId) {
    public static FileAbortedMessage of(String transferId) {
        return new FileAbortedMessage("file-aborted", transferId);
    }
}
