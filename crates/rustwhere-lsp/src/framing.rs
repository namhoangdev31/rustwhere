use anyhow::{Context, Result, bail};
use serde_json::Value;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Reads a single Content-Length framed JSON-RPC message (used by both LSP and DAP).
pub async fn read_framed_message<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Option<Value>> {
    let mut content_length: Option<usize> = None;

    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            return Ok(None); // EOF
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            if content_length.is_some() {
                break;
            }
            continue;
        }
        if let Some((name, val)) = trimmed.split_once(':')
            && name.eq_ignore_ascii_case("Content-Length")
        {
            content_length = Some(
                val.trim()
                    .parse::<usize>()
                    .context("invalid Content-Length header")?,
            );
        }
    }

    let len = match content_length {
        Some(len) => len,
        None => bail!("missing Content-Length header"),
    };

    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    let val: Value = serde_json::from_slice(&buf).context("invalid JSON-RPC payload")?;
    Ok(Some(val))
}

/// Writes a JSON-RPC message with Content-Length framing.
pub async fn write_framed_message<W: AsyncWrite + Unpin>(
    writer: &mut W,
    msg: &Value,
) -> Result<()> {
    let body = serde_json::to_vec(msg)?;
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    writer.write_all(header.as_bytes()).await?;
    writer.write_all(&body).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::BufReader;

    #[tokio::test]
    async fn roundtrips_framed_message() {
        let payload = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"});
        let mut wire = Vec::new();
        write_framed_message(&mut wire, &payload).await.unwrap();

        let mut reader = BufReader::new(wire.as_slice());
        let decoded = read_framed_message(&mut reader).await.unwrap().unwrap();
        assert_eq!(decoded, payload);
        assert!(read_framed_message(&mut reader).await.unwrap().is_none());
    }
}
