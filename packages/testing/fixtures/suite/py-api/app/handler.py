from app.store import add, ITEMS


def handle(item):
    add(item)
    return len(ITEMS)
