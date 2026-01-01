use super::{parse_connection_page, GithubFailure};
use serde_json::{json, Value};

#[test]
fn a_connection_page_that_cannot_be_walked_is_a_failed_read() {
    let page = parse_connection_page(&json!({
        "totalCount": 3,
        "pageInfo": { "hasNextPage": true, "endCursor": "CUR_1" },
        "nodes": [{ "id": "a" }, { "id": "b" }]
    }))
    .unwrap();
    assert_eq!(page.total, 3);
    assert_eq!(page.nodes.len(), 2);
    assert_eq!(page.next_cursor.as_deref(), Some("CUR_1"));

    let last = parse_connection_page(&json!({
        "totalCount": 1,
        "pageInfo": { "hasNextPage": false, "endCursor": "CUR_2" },
        "nodes": [{ "id": "a" }]
    }))
    .unwrap();
    assert_eq!(
        last.next_cursor, None,
        "the last page is walked no further, cursor or not"
    );

    for unwalkable in [
        // A page that says there is more but names no start for it would either loop on the
        // same page or silently drop the rest of the inventory.
        json!({ "totalCount": 3, "pageInfo": { "hasNextPage": true, "endCursor": null }, "nodes": [] }),
        json!({ "totalCount": 3, "pageInfo": { "hasNextPage": true, "endCursor": "" }, "nodes": [] }),
        json!({ "totalCount": 3, "pageInfo": { "hasNextPage": "yes", "endCursor": "CUR_1" }, "nodes": [] }),
        json!({ "totalCount": 3, "nodes": [] }),
        json!({ "totalCount": 3, "pageInfo": { "hasNextPage": false }, "nodes": {} }),
        json!({ "pageInfo": { "hasNextPage": false }, "nodes": [] }),
        // A connection the app cannot read at all comes back null, with no error beside it.
        Value::Null,
    ] {
        assert_eq!(
            parse_connection_page(&unwalkable).err(),
            Some(GithubFailure::BadPage),
            "{unwalkable} is not a walkable connection page"
        );
    }
}
