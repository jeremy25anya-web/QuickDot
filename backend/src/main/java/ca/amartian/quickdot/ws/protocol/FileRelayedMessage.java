package ca.amartian.quickdot.ws.protocol;

import java.util.List;

/** Sent to the uploader after {@code file-end}: who the file was passed to, so it knows whose receipts to expect. */
public record FileRelayedMessage(String type, String transferId, List<ParticipantView> recipients) {
    public static FileRelayedMessage of(String transferId, List<ParticipantView> recipients) {
        return new FileRelayedMessage("file-relayed", transferId, recipients);
    }
}
