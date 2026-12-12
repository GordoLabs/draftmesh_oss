# Images

Inline in prose: see ![Logo](img/logo.png) just above the fold, then keep reading.

![](assets/spacer.png)

![Alt text](shots/a.png "A title") followed by *emphasis*, **strong** and `code`.

A percent-escaped target ![a b](shots/a%20b.png) and an angle-bracket one ![angle](<sp ace.png>) in the same sentence.

Remote and inline data: ![remote](https://example.com/x.png) and ![dot](data:image/png;base64,iVBORw0KGgo=) both render without a fetcher.

An image beside a marker chip: ![Diagram](img/d.png) <!--@draftmesh{"type":"comment","id":"c-img-1","author":"maya","payload":{"text":"is this the current diagram?"}}--> and the prose keeps going.

- A list item with ![an image](img/li.png) inside it
- And a plain one

> A blockquote holding ![a quoted image](img/q.png) in its prose.

Reference-style images are deliberately NOT projected — this paragraph stays an opaque island: ![alt][logo-ref]

[logo-ref]: img/logo.png

This last paragraph carries no images at all and exists purely as plain prose so the editor always has somewhere safe to make an edit.
