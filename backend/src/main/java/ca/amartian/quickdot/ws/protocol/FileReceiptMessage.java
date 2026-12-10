package ca.amartian.quickdot.ws.protocol;

/** A recipient's verdict, forwarded to the uploader only: {@code ok} means the whole file arrived. */
public record FileReceiptMessage(String type, String transferId, ParticipantView by, boolean ok) {
    public static FileReceiptMessage of(String transferId, ParticipantView by, boolean ok) {
        return new FileReceiptMessage("file-receipt", transferId, by, ok);
    }
}
