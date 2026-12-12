# Image edge cases

Two images with nothing between them: ![One](a.png)![Two](b.png) and prose after.

Flush against text on both sides: x![Tight](t.png)y — no separating space at all.

A single-quoted title ![Alt](a.png 'A title') and a parenthesised one ![Alt](b.png (B title)).

Parentheses in the destination ![Alt](a(1).png) and an escaped pair ![Alt](c\(2\).png).

An empty destination ![Alt]() projects too — the fetcher's failure path is the honest answer.

A label with an escaped bracket ![a\]b](x.png) and one with a nested pair ![a[b]c](y.png).

An escaped bang \![NotAnImage](a.png) is plain text and produces no image node at all.

A doubled bang !![Alt](a.png) keeps its literal leading exclamation mark.

## Head ![Inline](h.png) tail

An image wrapped in a link [![Alt](a.png)](https://example.com/) must keep degrading to an island: the projection drops the enclosing mark, so the round-trip probe refuses it.

An image inside **strong ![Alt](a.png) text** degrades for the same reason.

1. An ordered item with ![an image](li.png) inside it
2. And a plain one

Plain closing prose with no image, so an edit always has somewhere safe to land.
